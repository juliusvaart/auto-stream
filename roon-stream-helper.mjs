import os from 'os';
import http from 'http';
import https from 'https';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HTTP_PORT = parseInt(process.env.HTTP_PORT || '4567', 10);
const STREAM_DEV = process.env.STREAM_DEV;
const EXT_ID = process.env.ROON_EXTENSION_ID || 'com.recordplayer.autostream';
const EXT_NAME = process.env.ROON_DISPLAY_NAME || 'Record player';
const EXT_LINE2 = process.env.ROON_DISPLAY_LINE2 || 'Streaming live';
const ARTWORK_PATH = path.join(__dirname, 'platenspeler.png');

const AUDIO_BUFFER_SIZE = 44100 * 2 * 2 * 12; // 12 seconds of S16_LE stereo PCM
const RECOGNITION_INTERVAL = 30_000;

const state = {
    core: null,
    session: null,
    arecord: null,          // single long-running capture process
    ffmpegProcs: new Set(), // one ffmpeg per active HTTP connection
    zoneId: null,   // raw value from settings (may be zone_id or output_id)
    zones: [],      // live zone list from subscribe_zones
    pendingStart: false,
    shouldStream: false,  // true between SIGUSR1 and SIGUSR2
    retryTimer: null,
    audioBuffer: Buffer.alloc(0),
    artworkData: null,     // Buffer of downloaded cover art (replaces platenspeler.png when recognized)
    artworkType: 'image/jpeg',
    recognitionTimer: null,
    currentSessionId: null,
};

const VERBOSE = process.env.VERBOSE === 'true';

function log(msg) {
    const ts = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    process.stdout.write(`${ts} [roon] ${msg}\n`);
}

function vlog(msg) {
    if (VERBOSE) log(msg);
}

function getLocalIp() {
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const iface of ifaces) {
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
    }
    return '127.0.0.1';
}

// Looked up again at every session start: at boot the network may not be up yet,
// and Roon must fetch the stream from an address it can reach.
let localIp = getLocalIp();
// Bumped when the cover changes, so Roon does not keep showing its cached image.
let artworkVersion = 0;

function artworkUrl() {
    return `http://${localIp}:${HTTP_PORT}/artwork.png?v=${artworkVersion}`;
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
const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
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
        if (state.artworkData) {
            res.writeHead(200, { 'Content-Type': state.artworkType, 'Content-Length': state.artworkData.length });
            res.end(state.artworkData);
        } else if (fs.existsSync(ARTWORK_PATH)) {
            const stat = fs.statSync(ARTWORK_PATH);
            vlog(`Artwork requested (${stat.size} bytes)`);
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': stat.size });
            fs.createReadStream(ARTWORK_PATH).pipe(res);
        } else {
            res.writeHead(404).end();
        }
    } else {
        res.writeHead(404).end();
    }
});

server.listen(HTTP_PORT, () => log(`Stream server on http://${localIp}:${HTTP_PORT}`));

function onAudioForRecognition(chunk) {
    state.audioBuffer = Buffer.concat([state.audioBuffer, chunk]);
    if (state.audioBuffer.length > AUDIO_BUFFER_SIZE) {
        state.audioBuffer = state.audioBuffer.subarray(state.audioBuffer.length - AUDIO_BUFFER_SIZE);
    }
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
    proc.stdout.on('data', onAudioForRecognition);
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
        }
    });
}

function stopAudio() {
    state.arecord?.kill('SIGTERM');
    state.arecord = null;
    state.audioBuffer = Buffer.alloc(0);
    for (const ff of state.ffmpegProcs) ff.kill('SIGTERM');
    state.ffmpegProcs.clear();
}

async function recognizeSong() {
    const MIN_BYTES = 44100 * 2 * 2 * 5; // at least 5 seconds of audio
    if (state.audioBuffer.length < MIN_BYTES) return null;

    const snapshot = Buffer.from(state.audioBuffer);
    const tmpFile = `/tmp/songrec-${Date.now()}.wav`;

    await new Promise((resolve) => {
        const ff = spawn('ffmpeg', [
            '-f', 's16le', '-ar', '44100', '-ac', '2', '-i', 'pipe:0',
            '-f', 'wav', '-y', tmpFile,
        ]);
        ff.stderr.on('data', () => {});
        ff.stdin.on('error', () => {});
        ff.on('exit', resolve);
        ff.on('error', resolve);
        ff.stdin.write(snapshot);
        ff.stdin.end();
    });

    return new Promise((resolve) => {
        const sr = spawn('songrec', ['audio-file-to-recognized-song', tmpFile]);
        let output = '';
        sr.stdout.on('data', d => { output += d.toString(); });
        sr.stderr.on('data', () => {});
        sr.on('exit', () => {
            fs.unlink(tmpFile, () => {});
            try { resolve(JSON.parse(output)?.track ?? null); }
            catch { resolve(null); }
        });
        sr.on('error', () => { fs.unlink(tmpFile, () => {}); resolve(null); });
    });
}

async function downloadArtwork(url) {
    return new Promise((resolve) => {
        const client = url.startsWith('https') ? https : http;
        client.get(url, (res) => {
            if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
            const type = res.headers['content-type'] || 'image/jpeg';
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ data: Buffer.concat(chunks), type }));
            res.on('error', () => resolve(null));
        }).on('error', () => resolve(null));
    });
}

async function runRecognition() {
    const sessionId = state.currentSessionId;
    if (!state.shouldStream || !sessionId) return;
    // The session may end while songrec or the download runs: then drop the result.
    const stillCurrent = () => state.shouldStream && state.currentSessionId === sessionId;

    log('Running songrec...');
    const track = await recognizeSong();
    if (!stillCurrent()) return;

    if (track) {
        const title = track.title || EXT_NAME;
        const artist = track.subtitle || '';
        log(`Recognized: ${artist} - ${title}`);

        const coverUrl = track.images?.coverart;
        if (coverUrl) {
            const artwork = await downloadArtwork(coverUrl);
            if (!stillCurrent()) return;
            if (artwork) {
                state.artworkData = artwork.data;
                state.artworkType = artwork.type;
                artworkVersion++;
                log(`Artwork updated (${state.artworkData.length} bytes)`);
            }
        }

        state.core?.services.RoonApiAudioInput.update_track_info({
            session_id: sessionId,
            info: {
                image_url: artworkUrl(),
                one_line:   { line1: title },
                two_line:   { line1: title, line2: artist },
                three_line: { line1: title, line2: artist, line3: '' },
            },
        }, () => {});
    } else {
        vlog('Song not recognized');
    }

    if (stillCurrent()) {
        state.recognitionTimer = setTimeout(runRecognition, RECOGNITION_INTERVAL);
    }
}

function startRecognitionLoop(sessionId) {
    state.currentSessionId = sessionId;
    state.recognitionTimer = setTimeout(runRecognition, RECOGNITION_INTERVAL);
    log(`Recognition loop started (every ${RECOGNITION_INTERVAL / 1000}s)`);
}

function stopRecognitionLoop() {
    clearTimeout(state.recognitionTimer);
    state.recognitionTimer = null;
    state.currentSessionId = null;
    if (state.artworkData) artworkVersion++;
    state.artworkData = null;
}

// The Roon session is gone (ended by Roon, a playback error, or capture failure):
// clean up and, while the record still plays, start a new one in 5s.
function onSessionLost(reason) {
    log(`Session ended (${reason})`);
    stopRecognitionLoop();
    state.session = null;
    stopAudio();
    clearTimeout(state.retryTimer);
    if (state.shouldStream) {
        log('Retrying in 5s');
        state.retryTimer = setTimeout(startSession, 5000);
    }
}

function startSession() {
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

    localIp = getLocalIp();
    const streamUrl = `http://${localIp}:${HTTP_PORT}/stream`;

    log(`Beginning session → zone ${resolvedZoneId}, stream URL ${streamUrl}`);
    if (localIp === '127.0.0.1') log('WARNING: no network address found — Roon cannot reach the stream');

    // Callbacks of an earlier session can still arrive after a new one has begun:
    // they must not touch the new session.
    const session = state.core.services.RoonApiAudioInput.begin_session(
        { zone_id: resolvedZoneId, display_name: EXT_NAME, icon_url: artworkUrl() },
        (msg, body) => {
            if (state.session !== session) return;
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
                        image_url: artworkUrl(),
                        one_line:   { line1: EXT_NAME },
                        two_line:   { line1: EXT_NAME, line2: EXT_LINE2 },
                        three_line: { line1: EXT_NAME, line2: EXT_LINE2, line3: '' },
                    },
                }, (msg, playBody) => {
                    if (state.session !== session) return;
                    const event = msg?.name ?? msg;
                    const detail = `Playback event: ${event} ${JSON.stringify(playBody ?? {})}`;
                    if (event === 'Time') vlog(detail); else log(detail);
                    if (event === 'StoppedUser') {
                        log('Stopped by user — waiting for next silence/audio cycle');
                        state.shouldStream = false;
                        onSessionLost(event);
                    } else if (['EndedNaturally', 'MediaError', 'ZoneNotFound', 'ZoneLost'].includes(event)) {
                        onSessionLost(event);
                    }
                });

                startRecognitionLoop(body.session_id);
                log('Session active, playback started');
            } else if (['ZoneNotFound', 'ZoneLost', 'SessionEnded'].includes(msg)) {
                onSessionLost(msg);
            }
        }
    );
    state.session = session;
}

function stopSession() {
    stopRecognitionLoop();
    if (state.session) {
        log('Ending session');
        state.session.end_session(() => {});
        state.session = null;
    }
    stopAudio();
}

process.on('SIGUSR1', () => { log('SIGUSR1 → start'); state.shouldStream = true; startSession(); });
process.on('SIGUSR2', () => { log('SIGUSR2 → stop'); state.shouldStream = false; state.pendingStart = false; clearTimeout(state.retryTimer); stopSession(); });
process.on('SIGTERM', () => { log('SIGTERM → cleanup'); stopSession(); server.close(); process.exit(0); });
process.on('SIGINT', () => { log('SIGINT → cleanup'); stopSession(); server.close(); process.exit(0); });
process.on('uncaughtException', (err) => { log(`CRASH uncaughtException: ${err.stack}`); stopSession(); process.exit(1); });
process.on('unhandledRejection', (reason) => { log(`CRASH unhandledRejection: ${reason}`); stopSession(); process.exit(1); });

let svcSettings, svcStatus;

const roon = new RoonApi({
    extension_id:    EXT_ID,
    display_name:    EXT_NAME,
    display_version: '1.0.0',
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
        stopRecognitionLoop();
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
            roon.save_config('settings', settings.values);
            const z = settings.values.zone;
            log(`Zone object: ${JSON.stringify(z)}`);
            state.zoneId = z?.zone_id ?? z?.output_id ?? z;
            log(`Zone set: ${state.zoneId}`);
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
