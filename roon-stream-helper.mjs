import os from 'os';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

for (const bin of ['arecord', 'ffmpeg']) {
    if (spawnSync('which', [bin]).status !== 0) {
        process.stderr.write(`Missing required binary: ${bin}\n`);
        process.exit(1);
    }
}

import RoonApi from 'node-roon-api';
import RoonApiSettings from 'node-roon-api-settings';
import RoonApiStatus from 'node-roon-api-status';
import RoonApiAudioInput from 'node-roon-api-audioinput';
import RoonApiTransport from 'node-roon-api-transport';
import { keepNameRegistered } from './dhcp-name.mjs';
import { createAirPlay } from './airplay.mjs';
import { createBluetooth } from './bluetooth.mjs';
import { currentSettings } from './settings.mjs';
import { createWebUi } from './web-ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Settings without a value in .env get their initial value.
Object.assign(process.env, currentSettings(process.env));

const HTTP_PORT = parseInt(process.env.HTTP_PORT || '4567', 10);
const WEB_PORT = 80; // the web interface, so its address needs no port
const STREAM_DEV = process.env.STREAM_DEV;
const EXT_ID = process.env.ROON_EXTENSION_ID || 'com.recordplayer.autostream';
const EXT_NAME = process.env.ROON_DISPLAY_NAME || 'Record player';
const EXT_LINE2 = process.env.ROON_DISPLAY_LINE2 || 'Streaming live';
const ARTWORK_PATH = path.join(__dirname, 'platenspeler.png');
const CUSTOM_ARTWORK_PATH = path.join(__dirname, 'artwork.custom'); // uploaded in the web interface
// Set by roon-connect-stream.sh: its process ID, to signal it from the web interface.
const SUPERVISOR_PID = parseInt(process.env.SUPERVISOR_PID, 10) || null;

const state = {
    core: null,
    session: null,          // Roon session
    player: null,           // AirPlay or Bluetooth: { output, name, streaming, sink, abort, watch }
    problem: '',            // why the player does not stream, for the web interface
    arecord: null,          // single long-running capture process
    ffmpegProcs: new Set(), // one ffmpeg per active HTTP connection
    zoneId: null,   // raw value from settings (may be zone_id or output_id)
    zones: [],      // live zone list from subscribe_zones
    pendingStart: false,
    shouldStream: false,  // true between SIGUSR1 and SIGUSR2
    stoppedByUser: false, // stopped by hand while the record may still play
    retryTimer: null,
};

function log(msg) {
    const ts = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    process.stdout.write(`${ts} [roon] ${msg}\n`);
}

function vlog(msg) {
    if (process.env.VERBOSE === 'true') log(msg); // can change while running
}

// The host Roon fetches the stream from. A hostname, not an IP address: since
// Roon Server 2.75 Roon refuses channel URLs that point at a local IP
// ("[internetradio] refusing blocked channel URL"). The Roon Core must be able
// to resolve it; set STREAM_HOST when <hostname>.local does not resolve there.
const DEFAULT_STREAM_HOST = `${os.hostname()}.local`;
const STREAM_HOST = process.env.STREAM_HOST || DEFAULT_STREAM_HOST;
const streamUrl = `http://${STREAM_HOST}:${HTTP_PORT}/stream`;

function artworkFile() {
    return fs.existsSync(CUSTOM_ARTWORK_PATH) ? CUSTOM_ARTWORK_PATH : ARTWORK_PATH;
}

// Changes with the image, so Roon does not keep showing its cached one.
function artworkVersion() {
    return Math.round(fs.statSync(artworkFile(), { throwIfNoEntry: false })?.mtimeMs ?? 0);
}

function artworkUrl() {
    return `http://${STREAM_HOST}:${HTTP_PORT}/artwork.png?v=${artworkVersion()}`;
}

// The MIME type by content, or null when it is not an image Roon can show.
function imageType(data) {
    if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
    if (data.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) return 'image/png';
    return null;
}

function trackInfo() {
    return {
        image_url: artworkUrl(),
        one_line:   { line1: EXT_NAME },
        two_line:   { line1: EXT_NAME, line2: EXT_LINE2 },
        three_line: { line1: EXT_NAME, line2: EXT_LINE2, line3: '' },
    };
}

// Resolve a stored zone/output ID to an actual zone_id using the live zone list.
function resolveZoneId(id) {
    if (!id) return null;
    const byZone = state.zones.find(z => z.zone_id === id);
    if (byZone) return byZone.zone_id;
    const byOutput = state.zones.find(z => z.outputs?.some(o => o.output_id === id));
    if (byOutput) return byOutput.zone_id;
    return null;
}

// Each HTTP connection gets its own fresh ffmpeg so Roon always receives a
// complete FLAC header — required because Roon probes the URL before playback.
function handleRequest(req, res) {
    const pathname = req.url.split('?')[0];
    if (webUi.handle(req, res, pathname)) return;
    if (pathname === '/stream') {
        log(`HTTP ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
        const source = state.arecord;
        if (!source) {
            log('No capture running — answering 503');
            res.writeHead(503).end();
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'audio/flac',
            'Cache-Control': 'no-cache',
            'Transfer-Encoding': 'chunked',
        });

        const ff = spawn('ffmpeg', [
            '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0',
            '-f', 'flac', '-compression_level', '0', '-',
        ]);
        state.ffmpegProcs.add(ff);
        ff.stderr.on('data', () => {});
        // Writing to an ffmpeg that has just exited raises EPIPE; unhandled, it would crash the helper.
        ff.stdin.on('error', () => {});
        ff.on('error', (err) => { log(`ffmpeg failed: ${err.message}`); state.ffmpegProcs.delete(ff); res.end(); });
        ff.stdout.on('data', (chunk) => { if (!res.writableEnded) res.write(chunk); });
        ff.on('exit', (code) => { vlog(`ffmpeg exited (${code})`); state.ffmpegProcs.delete(ff); });

        // Wire arecord → this ffmpeg
        source.stdout.on('data', onAudioData);
        function onAudioData(chunk) { if (ff.stdin.writable) ff.stdin.write(chunk); }

        log(`Roon connected (${state.ffmpegProcs.size} active)`);
        req.on('close', () => {
            source.stdout.removeListener('data', onAudioData);
            ff.stdin.end();
            ff.kill('SIGTERM');
            log(`Roon disconnected (${state.ffmpegProcs.size - 1} active)`);
        });
    } else if (pathname === '/artwork.png') {
        let data;
        try { data = fs.readFileSync(artworkFile()); }
        catch { res.writeHead(404).end(); return; }
        vlog(`Artwork requested (${data.length} bytes)`);
        res.writeHead(200, { 'Content-Type': imageType(data) ?? 'application/octet-stream', 'Content-Length': data.length });
        res.end(data);
    } else {
        res.writeHead(404).end();
    }
}

// The outputs other than Roon. Roon fetches the stream itself; these get it on stdin of a command.
const players = {
    airplay: createAirPlay(process.env),
    bluetooth: createBluetooth(process.env),
};

const usesRoon = () => !Object.hasOwn(players, process.env.OUTPUT);

const webUi = createWebUi({
    env: process.env,
    ...players,
    onChange: onSettingsChanged,
    streamHost: STREAM_HOST,
    defaultStreamHost: DEFAULT_STREAM_HOST,
    artwork: {
        info: () => ({ custom: fs.existsSync(CUSTOM_ARTWORK_PATH), version: artworkVersion() }),
        save(data) {
            if (!imageType(data)) return false;
            fs.writeFileSync(`${CUSTOM_ARTWORK_PATH}.tmp`, data);
            fs.renameSync(`${CUSTOM_ARTWORK_PATH}.tmp`, CUSTOM_ARTWORK_PATH);
            onArtworkChanged();
            return true;
        },
        reset() {
            fs.rmSync(CUSTOM_ARTWORK_PATH, { force: true });
            onArtworkChanged();
        },
    },
    getStatus: () => ({
        core: state.core?.display_name ?? null,
        // An output ID stays valid when Roon groups or ungroups zones.
        zones: state.zones.filter(z => z.outputs?.length).map(z => ({ id: z.outputs[0].output_id, name: z.display_name })),
        zone: state.zones.find(z => z.zone_id === resolveZoneId(state.zoneId))?.outputs?.[0]?.output_id ?? null,
        hasZone: !!state.zoneId,
        output: usesRoon() ? 'roon' : process.env.OUTPUT,
        speaker: state.player?.name ?? '',
        problem: state.problem,
        wanted: state.shouldStream,
        streaming: !!state.session?.session_id || !!state.player?.streaming,
        stoppedByUser: state.stoppedByUser,
    }),
    setZone(outputId) {
        const zone = state.zones.find(z => z.outputs?.some(o => o.output_id === outputId));
        if (!zone) return false;
        const values = { ...roon.load_config('settings'), zone: { output_id: outputId, name: zone.display_name } };
        setZone(values);
        svcSettings.update_settings(settingsSchema(values));
        return true;
    },
    stopStream() {
        log('Stopped in the web interface — waiting for next silence/audio cycle');
        stopStreaming();
        state.stoppedByUser = true;
    },
    // The shell starts the stream, so that it also stops it after silence.
    requestStart: () => signalSupervisor('SIGUSR1'),
    reload: () => signalSupervisor('SIGHUP'),
    restart: () => shutdown('Restarting to apply settings'),
    log,
});

const server = http.createServer(handleRequest);
server.listen(HTTP_PORT, () => log(`Stream server on port ${HTTP_PORT}, Roon fetches ${streamUrl}`));

if (HTTP_PORT !== WEB_PORT) {
    const webServer = http.createServer(handleRequest);
    // Another web server may use the port. That must not stop the stream.
    webServer.on('error', (err) => log(`Web interface not on port ${WEB_PORT} (${err.code}), only on port ${HTTP_PORT}`));
    webServer.listen(WEB_PORT, () => log(`Web interface on port ${WEB_PORT}`));
}

keepNameRegistered(STREAM_HOST, log);

function signalSupervisor(signal) {
    if (!SUPERVISOR_PID) return false;
    try { return process.kill(SUPERVISOR_PID, signal); }
    catch (err) { log(`Cannot signal the main script: ${err.message}`); return false; }
}

function onArtworkChanged() {
    log('Artwork changed');
    if (!state.core || !state.session?.session_id) return;
    state.core.services.RoonApiAudioInput.update_track_info(
        { session_id: state.session.session_id, info: trackInfo() }, () => {});
}

function startAudio() {
    if (state.arecord) return;

    log(`Starting audio capture (${STREAM_DEV})`);

    const proc = spawn('arecord', [
        '-D', STREAM_DEV, '-f', 'S16_LE', '-c', '2', '-r', '44100', '-t', 'raw',
        '--buffer-size=524288', '--period-size=131072',
    ]);
    state.arecord = proc;
    proc.stderr.on('data', (d) => vlog(`arecord: ${d.toString().trim()}`));
    // Keep reading while Roon is not connected: otherwise the pipe fills up, arecord
    // blocks, and the stream starts with stale audio.
    proc.stdout.resume();
    proc.on('error', (err) => log(`arecord failed: ${err.message}`));
    proc.on('exit', (code) => {
        // stopAudio() clears state.arecord before the exit arrives; only an unexpected
        // exit of the current capture still finds itself there.
        if (state.arecord !== proc) return;
        log(`arecord exited unexpectedly (${code})`);
        state.arecord = null;
        if (state.session) {
            state.session.end_session(() => {});
            onSessionLost('capture stopped');
        } else if (state.player) {
            onPlayerLost('The sound card stopped recording.');
        }
    });
}

function stopAudio() {
    state.arecord?.kill('SIGTERM');
    state.arecord = null;
    for (const ff of state.ffmpegProcs) ff.kill('SIGTERM');
    state.ffmpegProcs.clear();
}

// The Roon session is gone (ended by Roon, a playback error, or capture failure):
// clean up and, while the record still plays, start a new one in 5s.
function onSessionLost(reason) {
    log(`Session ended (${reason})`);
    state.session = null;
    stopAudio();
    clearTimeout(state.retryTimer);
    if (state.shouldStream) {
        log('Retrying in 5s');
        state.retryTimer = setTimeout(startSession, 5000);
    }
}

// AirPlay and Bluetooth. Starting and stopping take seconds, so they are queued: a new player
// only starts when the previous one has stopped.
let playerWork = Promise.resolve();
const MAX_SINK_BACKLOG = 44100 * 4; // bytes; 1 second

function startPlayer(output) {
    if (state.player) { log('Player already active'); return; }
    const player = { output, name: '', streaming: false, sink: null, abort: new AbortController(), watch: null };
    state.player = player;
    const isCurrent = () => state.player === player;

    playerWork = playerWork.then(async () => {
        if (!isCurrent()) return;
        try {
            if (!process.env[players[output].targetKey]) throw new Error('No speaker chosen yet.');
            const { name, command } = await players[output].start(player.abort.signal);
            if (!isCurrent()) return;

            startAudio();
            const source = state.arecord;
            const sink = spawn(...command);
            const onData = (chunk) => {
                // A speaker that falls behind skips audio; it must not lag more and more.
                if (sink.stdin.writable && sink.stdin.writableLength < MAX_SINK_BACKLOG) sink.stdin.write(chunk);
            };
            source.stdout.on('data', onData);
            sink.stdin.on('error', () => {});
            sink.stderr.on('data', (d) => log(`${command[0]}: ${d.toString().trim()}`));
            sink.on('error', (err) => log(`${command[0]} failed: ${err.message}`));
            sink.on('close', () => {
                source.stdout.removeListener('data', onData);
                if (isCurrent()) onPlayerLost(`The connection to ${name} was lost.`);
            });
            Object.assign(player, { name, sink, streaming: true });
            state.problem = '';
            log(`Streaming to ${name} (${output})`);

            if (players[output].isPlaying) player.watch = setInterval(async () => {
                try {
                    if (await players[output].isPlaying() || !isCurrent()) return;
                    log('Stopped at the speaker — waiting for next silence/audio cycle');
                    stopStreaming();
                    state.stoppedByUser = true;
                } catch (err) {
                    if (isCurrent()) onPlayerLost(err.message);
                }
            }, 5000);
        } catch (err) {
            if (isCurrent()) onPlayerLost(err.message);
        }
    });
}

function stopPlayer() {
    const player = state.player;
    if (!player) return;
    state.player = null;
    clearInterval(player.watch);
    player.abort.abort();
    player.sink?.kill('SIGTERM');
    stopAudio();
    playerWork = playerWork.then(() => players[player.output].stop())
        .catch(err => log(`Stopping ${player.output}: ${err.message}`));
}

// Like onSessionLost: clean up and, while the record still plays, try again in 5s.
function onPlayerLost(problem) {
    if (problem !== state.problem) log(`${problem} Trying again every 5s.`);
    stopPlayer();
    state.problem = problem;
    clearTimeout(state.retryTimer);
    if (state.shouldStream) state.retryTimer = setTimeout(startSession, 5000);
}

function onSettingsChanged(keys) {
    const player = players[process.env.OUTPUT];
    if (keys.includes('OUTPUT') || (player && keys.includes(player.targetKey))) {
        log(`Output: ${process.env.OUTPUT}`);
        state.problem = '';
        restartStream();
    } else if (player && keys.includes(player.volumeKey) && state.player?.streaming) {
        player.setVolume(process.env[player.volumeKey]).catch(err => log(`Setting the volume failed: ${err.message}`));
    }
}

// Moves a running stream to the output, speaker or zone that is set now, or starts one that
// was waiting for it.
function restartStream() {
    if (!state.shouldStream) return;
    clearTimeout(state.retryTimer);
    state.pendingStart = false;
    stopSession();
    startSession();
}

function startSession() {
    if (usesRoon()) startRoonSession();
    else startPlayer(process.env.OUTPUT);
}

function startRoonSession() {
    if (!state.core || !state.zoneId) {
        log(`Start requested but not ready (core=${!!state.core}, zone=${!!state.zoneId}) — will start once paired`);
        state.pendingStart = true;
        return;
    }
    if (state.session) { log('Session already active'); return; }

    const resolvedZoneId = resolveZoneId(state.zoneId);
    if (!resolvedZoneId) {
        log(`Cannot resolve zone ID "${state.zoneId}" — zone list: ${state.zones.map(z => z.zone_id).join(', ') || '(empty)'}`);
        state.pendingStart = true;
        return;
    }

    startAudio();

    log(`Beginning session → zone ${resolvedZoneId}, stream URL ${streamUrl}`);

    // Callbacks of an earlier session can still arrive after a new one has begun:
    // they must not touch the new session.
    const session = state.core.services.RoonApiAudioInput.begin_session(
        { zone_id: resolvedZoneId, display_name: EXT_NAME, icon_url: artworkUrl() },
        (msg, body) => {
            if (state.session !== session) {
                // Stopped before Roon confirmed the session: it could not be ended until now.
                if (msg === 'SessionBegan') session.end_session(() => {});
                return;
            }
            if (msg === 'SessionBegan') {
                state.core.services.RoonApiAudioInput.update_transport_controls({
                    session_id: body.session_id,
                    controls: { is_previous_allowed: false, is_next_allowed: false },
                }, () => {});

                state.core.services.RoonApiAudioInput.play({
                    session_id: body.session_id,
                    type: 'channel',
                    slot: 'play',
                    media_url: streamUrl,
                    info: {
                        is_seek_allowed: false,
                        is_pause_allowed: false,
                        ...trackInfo(),
                    },
                }, (msg, playBody) => {
                    if (state.session !== session) return;
                    const event = msg?.name ?? msg;
                    const detail = `Playback event: ${event} ${JSON.stringify(playBody ?? {})}`;
                    if (event === 'Time') vlog(detail); else log(detail);
                    if (event === 'StoppedUser') {
                        log('Stopped by user — waiting for next silence/audio cycle');
                        state.shouldStream = false;
                        state.stoppedByUser = true;
                        onSessionLost(event);
                    } else if (['EndedNaturally', 'MediaError', 'ZoneNotFound', 'ZoneLost'].includes(event)) {
                        onSessionLost(event);
                    }
                });

                log('Session active, playback started');
            } else if (['ZoneNotFound', 'ZoneLost', 'SessionEnded'].includes(msg)) {
                onSessionLost(msg);
            }
        }
    );
    state.session = session;
}

function stopSession() {
    if (state.session) {
        log('Ending session');
        state.session.end_session(() => {});
        state.session = null;
    }
    stopPlayer();
    stopAudio();
}

function stopStreaming() {
    state.shouldStream = false;
    state.problem = '';
    state.stoppedByUser = false;
    state.pendingStart = false;
    clearTimeout(state.retryTimer);
    stopSession();
}

async function shutdown(reason) {
    log(reason);
    state.shouldStream = false;
    clearTimeout(state.retryTimer);
    stopSession();
    server.close();
    // Give OwnTone or the Bluetooth speaker the time to stop.
    await Promise.race([playerWork, new Promise(resolve => setTimeout(resolve, 3000))]);
    process.exit(0);
}

// values: the settings as Roon stores them, { zone: { output_id, name } }.
function setZone(values) {
    roon.save_config('settings', values);
    const previous = resolveZoneId(state.zoneId);
    const z = values.zone;
    log(`Zone object: ${JSON.stringify(z)}`);
    state.zoneId = z?.zone_id ?? z?.output_id ?? z;
    log(`Zone set: ${state.zoneId}`);
    if (usesRoon() && resolveZoneId(state.zoneId) !== previous) restartStream();
}

process.on('SIGUSR1', () => { log('SIGUSR1 → start'); state.shouldStream = true; state.stoppedByUser = false; startSession(); });
process.on('SIGUSR2', () => { log('SIGUSR2 → stop'); stopStreaming(); });
process.on('SIGTERM', () => shutdown('SIGTERM → cleanup'));
process.on('SIGINT', () => shutdown('SIGINT → cleanup'));
process.on('uncaughtException', (err) => { log(`CRASH uncaughtException: ${err.stack}`); stopSession(); process.exit(1); });
process.on('unhandledRejection', (reason) => { log(`CRASH unhandledRejection: ${reason}`); stopSession(); process.exit(1); });

let svcSettings, svcStatus;

const roon = new RoonApi({
    extension_id:    EXT_ID,
    display_name:    EXT_NAME,
    display_version: '2.1.0',
    publisher:       'Julius van der Vaart',
    email:           'julius@vanderva.art',
    log_level:       'none',

    core_paired: (core) => {
        state.core = core;
        log(`Paired with: ${core.display_name}`);
        svcStatus.set_status('Connected — ready to stream', false);

        core.services.RoonApiTransport.subscribe_zones((response, msg) => {
            if (response === 'Subscribed') {
                state.zones = msg.zones || [];
                log(`Zones: ${state.zones.map(z => `${z.display_name} (${z.zone_id})`).join(', ')}`);
            } else if (response === 'Changed') {
                if (msg.zones_added)   state.zones.push(...msg.zones_added);
                if (msg.zones_removed) {
                    const removed = new Set(msg.zones_removed.map(z => z.zone_id));
                    state.zones = state.zones.filter(z => !removed.has(z.zone_id));
                }
                if (msg.zones_changed) {
                    for (const z of msg.zones_changed) {
                        const i = state.zones.findIndex(x => x.zone_id === z.zone_id);
                        if (i >= 0) state.zones[i] = z;
                    }
                }
            }
            if (state.pendingStart) {
                state.pendingStart = false;
                log('Resuming pending start after zone sync');
                startSession();
            }
        });
    },

    core_unpaired: (core) => {
        log(`Unpaired from: ${core.display_name}`);
        state.core = null;
        state.zones = [];
        if (!usesRoon()) return; // the stream does not depend on Roon
        state.session = null;
        stopAudio();
        clearTimeout(state.retryTimer);
        // The shell only signals on a change in level, so while the record still plays
        // the session must come back on its own once the core pairs again.
        state.pendingStart = state.shouldStream;
        if (state.pendingStart) log('Will resume streaming when the core pairs again');
    },
});

const settingsSchema = (vals) => ({
    values: vals,
    layout: [{
        type: 'zone',
        title: 'Zone',
        subtitle: 'Roon zone to stream to when a record is detected',
        setting: 'zone',
    }],
    has_error: !vals.zone,
});

svcSettings = new RoonApiSettings(roon, {
    get_settings: (cb) => cb(settingsSchema(roon.load_config('settings') || {})),
    save_settings: (req, isDryRun, settings) => {
        const layout = settingsSchema(settings.values);
        req.send_complete(layout.has_error ? 'NotValid' : 'Success', { settings: layout });
        if (!isDryRun && !layout.has_error) {
            setZone(settings.values);
        }
    },
});

const saved = roon.load_config('settings') || {};
if (saved.zone) {
    const z = saved.zone;
    state.zoneId = z?.zone_id ?? z?.output_id ?? z;
    log(`Restored zone: ${state.zoneId}`);
}

svcStatus = new RoonApiStatus(roon);

roon.init_services({
    provided_services: [svcSettings, svcStatus],
    required_services: [RoonApiAudioInput, RoonApiTransport],
});

log(`Starting Roon discovery (${EXT_ID})`);
roon.start_discovery();
