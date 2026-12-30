// Web interface: the page, its JSON API, and the live status and level events.
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { execFile, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

import { currentSettings, needsRestart, saveSettings, validateSettings } from './settings.mjs';

const run = promisify(execFile);

const PAGE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web', 'index.html');
const MAX_JSON_BYTES = 16 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const EVENT_INTERVAL = 200; // ms

class HttpError extends Error {
    constructor(status, message, fields) {
        super(message);
        this.status = status;
        this.fields = fields;
    }
}

// ── Access ───────────────────────────────────────────────────────────────────
// There is no password, so other websites must be kept out: a page elsewhere can make
// the visitor's browser send requests to this device.

// Only names that are really ours. A foreign name that points at this device's address
// (DNS rebinding) is refused.
function isOwnHost(hostHeader, streamHost) {
    let name;
    try { name = new URL(`http://${hostHeader}`).hostname.toLowerCase(); }
    catch { return false; }
    if (net.isIP(name.replace(/^\[|\]$/g, ''))) return true;
    const own = os.hostname().toLowerCase();
    return ['localhost', own, `${own}.local`, streamHost.toLowerCase()].includes(name);
}

function isSameOrigin(req) {
    try { return new URL(req.headers.origin).host === req.headers.host.toLowerCase(); }
    catch { return false; }
}

// ── Requests ─────────────────────────────────────────────────────────────────

async function readBody(req, maxBytes) {
    const tooLarge = () => new HttpError(413, 'That file is too large.');
    if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) throw tooLarge();
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function readJson(req) {
    const body = await readBody(req, MAX_JSON_BYTES);
    let data;
    try { data = JSON.parse(body.toString('utf8')); }
    catch { throw new HttpError(400, 'The request is not valid JSON.'); }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new HttpError(400, 'The request is not a JSON object.');
    }
    return data;
}

function sendJson(res, status, data, onSent) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data), onSent);
}

// ── Level ────────────────────────────────────────────────────────────────────

// Measures like audio-level.sh (RMS of the last second, both channels), but continuously.
function createMeter(device, log) {
    const WINDOW = 44100 * 2; // samples in 1 second
    let proc = null;
    let running = false;
    let retryTimer = null;
    let blocks = [];
    let odd = null; // half a sample left over from the previous chunk
    let lastData = 0;

    function onData(chunk) {
        if (odd) chunk = Buffer.concat([odd, chunk]);
        odd = chunk.length % 2 ? Buffer.from(chunk.subarray(-1)) : null;
        const count = Math.floor(chunk.length / 2);
        let sum = 0;
        for (let i = 0; i < count; i++) sum += (chunk.readInt16LE(i * 2) / 32768) ** 2;
        blocks.push({ sum, count });
        let total = blocks.reduce((n, b) => n + b.count, 0);
        while (total - blocks[0].count >= WINDOW) total -= blocks.shift().count;
        lastData = Date.now();
    }

    function capture() {
        blocks = [];
        odd = null;
        const current = spawn('arecord', ['-q', '-D', device, '-f', 'S16_LE', '-c', '2', '-r', '44100', '-t', 'raw']);
        proc = current;
        current.stdout.on('data', onData);
        current.stderr.resume();
        current.on('error', (err) => log(`Level meter: ${err.message}`));
        current.on('close', () => {
            if (proc !== current) return;
            proc = null;
            if (running) retryTimer = setTimeout(capture, 2000);
        });
    }

    return {
        start() {
            if (running) return;
            running = true;
            capture();
        },
        stop() {
            running = false;
            clearTimeout(retryTimer);
            const current = proc;
            proc = null;
            current?.kill('SIGTERM');
        },
        // Whole dB, or null when there is no signal.
        level() {
            if (!blocks.length || Date.now() - lastData > 1500) return null;
            const sum = blocks.reduce((n, b) => n + b.sum, 0);
            const count = blocks.reduce((n, b) => n + b.count, 0);
            const db = Math.round(10 * Math.log10(sum / count));
            return db > -100 ? db : null;
        },
    };
}

// ── Input gain ───────────────────────────────────────────────────────────────

const GAIN_CONTROLS = ['PGA Gain Left', 'PGA Gain Right'];

// Depending on the driver the control is a list of values in dB, or a number. For a list, the
// value is the position in it and labels holds its texts.
export function parseGain(output) {
    const items = output.match(/^\s*Items: (.+)$/m);
    if (items) {
        const labels = [...items[1].matchAll(/'([^']*)'/g)].map(m => m[1]);
        const value = labels.indexOf(output.match(/^\s*Item0: '([^']*)'/m)?.[1]);
        return value < 0 ? null : { min: 0, max: labels.length - 1, value, labels };
    }
    const limits = output.match(/Limits:\s*(?:(?:Playback|Capture)\s+)*(-?\d+) - (-?\d+)/);
    const value = output.match(/:\s*(?:(?:Playback|Capture)\s+)*(-?\d+) \[\d+%\]/);
    return limits && value ? { min: Number(limits[1]), max: Number(limits[2]), value: Number(value[1]) } : null;
}

// null when the card has no such control.
async function readGain() {
    try { return parseGain((await run('amixer', ['-c', '0', 'sget', GAIN_CONTROLS[0]])).stdout); }
    catch { return null; }
}

async function setGain(value, log) {
    const gain = await readGain();
    if (!gain) throw new HttpError(409, 'This sound card has no input gain control.');
    if (!Number.isInteger(value) || value < gain.min || value > gain.max) {
        throw new HttpError(400, `Input gain must be from ${gain.min} to ${gain.max}.`);
    }
    const setting = gain.labels ? gain.labels[value] : String(value);
    try {
        // "--": the setting can be negative.
        for (const control of GAIN_CONTROLS) await run('amixer', ['-c', '0', '--', 'sset', control, setting]);
    } catch (err) {
        log(`Setting input gain failed: ${err.message}`);
        throw new HttpError(500, 'The sound card did not accept this gain.');
    }
    log(`Input gain set to ${setting}`);
    try { await run('alsactl', ['store']); }
    catch (err) {
        log(`alsactl store failed: ${err.message}`);
        throw new HttpError(500, 'The gain is set, but could not be saved. It is lost after a reboot.');
    }
    return readGain();
}

// ── Web interface ────────────────────────────────────────────────────────────

/**
 * env          the settings in use; updated when they are saved
 * artwork      { info(), save(buffer), reset() }
 * getStatus    () => plain object for the page
 * airplay      see airplay.mjs
 * bluetooth    see bluetooth.mjs
 * onChange     (keys) => void, after settings have changed
 * setZone      (outputId) => false when the zone does not exist
 * stopStream   () => void
 * reload       () => false when the supervising shell cannot be reached
 * requestStart () => false when the supervising shell cannot be reached
 * restart      () => void, ends this process; the shell starts it again
 */
export function createWebUi({ env, streamHost, defaultStreamHost, artwork, airplay, bluetooth, getStatus, onChange, setZone, stopStream, reload, requestStart, restart, log }) {
    const meter = createMeter(env.MONITOR_DEV, log);
    const clients = new Set();
    let eventTimer = null;
    let lastStatus = '';

    function sendEvents() {
        const status = JSON.stringify(getStatus());
        let message = `event: level\ndata: ${JSON.stringify(meter.level())}\n\n`;
        if (status !== lastStatus) message += `event: status\ndata: ${status}\n\n`;
        lastStatus = status;
        for (const res of clients) {
            // A phone that lost its connection stops reading: do not queue levels for it.
            if (!res.writableNeedDrain) res.write(message);
            else res.missedStatus = true;
        }
    }

    function openEvents(req, res) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        const sendStatus = () => res.write(`event: status\ndata: ${JSON.stringify(getStatus())}\n\n`);
        res.write('retry: 1000\n\n');
        sendStatus();
        res.on('drain', () => {
            if (!res.missedStatus) return;
            res.missedStatus = false;
            sendStatus();
        });
        clients.add(res);
        if (clients.size === 1) {
            meter.start();
            eventTimer = setInterval(sendEvents, EVENT_INTERVAL);
        }
        res.on('close', () => {
            clients.delete(res);
            if (clients.size > 0) return;
            clearInterval(eventTimer);
            meter.stop();
        });
    }

    async function changeSettings(req, res) {
        const { values, errors } = validateSettings(await readJson(req));
        if (Object.keys(errors).length) throw new HttpError(400, 'Some settings are not valid.', errors);
        const before = currentSettings(env);
        const keys = Object.keys(values).filter(key => values[key] !== before[key]);
        if (keys.length) {
            saveSettings(env.CONFIG_FILE, values);
            Object.assign(env, values);
            log(`Settings saved: ${keys.map(key => `${key}=${values[key]}`).join(', ')}`);
        }
        // The shell reads .env again first, so a restarted helper gets the new values.
        const applied = keys.length === 0 || reload();
        const restarting = applied && needsRestart(keys);
        sendJson(res, 200, { settings: currentSettings(env), applied, restarting }, restarting ? restart : undefined);
        if (keys.length && !restarting) onChange(keys);
    }

    // Messages of the speaker modules are written for the user.
    async function speakers(action) {
        try { return await action(); }
        catch (err) {
            log(`Speakers: ${err.message}`);
            throw new HttpError(503, err.message);
        }
    }

    async function speakerId(req) {
        const { id } = await readJson(req);
        const { errors } = validateSettings({ BLUETOOTH_DEVICE: id });
        if (errors.BLUETOOTH_DEVICE) throw new HttpError(400, errors.BLUETOOTH_DEVICE);
        return id;
    }

    const routes = {
        'GET /': (req, res) => {
            const page = fs.readFileSync(PAGE_PATH);
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache',
                'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-ancestors 'none'",
            });
            res.end(page);
        },
        'GET /api/settings': async (req, res) => {
            sendJson(res, 200, { settings: currentSettings(env), defaultStreamHost, gain: await readGain(), artwork: artwork.info() });
        },
        'POST /api/settings': changeSettings,
        'GET /api/events': openEvents,
        'GET /api/log': async (req, res) => {
            try {
                const { stdout } = await run('journalctl', ['-t', 'auto-stream', '-n', '200', '-o', 'cat', '--no-pager'],
                    { maxBuffer: 4 * 1024 * 1024 });
                sendJson(res, 200, { log: stdout });
            } catch (err) {
                log(`Reading the log failed: ${err.message}`);
                throw new HttpError(500, 'The log could not be read.');
            }
        },
        'POST /api/zone': async (req, res) => {
            const { id } = await readJson(req);
            if (typeof id !== 'string' || !setZone(id)) throw new HttpError(409, 'Roon does not offer this zone right now.');
            sendJson(res, 200, {});
        },
        'GET /api/airplay': async (req, res) => {
            sendJson(res, 200, { devices: await speakers(() => airplay.devices()) });
        },
        'GET /api/bluetooth': async (req, res) => {
            sendJson(res, 200, { devices: await speakers(() => bluetooth.devices()) });
        },
        'POST /api/bluetooth/scan': async (req, res) => {
            sendJson(res, 200, { devices: await speakers(() => bluetooth.scan()) });
        },
        'POST /api/bluetooth/pair': async (req, res) => {
            const id = await speakerId(req);
            await speakers(() => bluetooth.pair(id));
            sendJson(res, 200, {});
        },
        'POST /api/bluetooth/forget': async (req, res) => {
            const id = await speakerId(req);
            await speakers(() => bluetooth.forget(id));
            sendJson(res, 200, {});
        },
        'POST /api/gain': async (req, res) => {
            const { value } = await readJson(req);
            sendJson(res, 200, { gain: await setGain(value, log) });
        },
        'POST /api/stream': async (req, res) => {
            const { action } = await readJson(req);
            if (action === 'stop') stopStream();
            else if (action !== 'start') throw new HttpError(400, 'Unknown action.');
            else if (!requestStart()) throw new HttpError(409, 'The detection script is not running, so the stream cannot start.');
            sendJson(res, 200, {});
        },
        'PUT /api/artwork': async (req, res) => {
            if (!artwork.save(await readBody(req, MAX_IMAGE_BYTES))) throw new HttpError(400, 'Choose a JPEG or PNG image.');
            sendJson(res, 200, { artwork: artwork.info() });
        },
        'DELETE /api/artwork': (req, res) => {
            artwork.reset();
            sendJson(res, 200, { artwork: artwork.info() });
        },
    };

    // Answers the request, or returns false when the path is not part of the web interface.
    function handle(req, res, pathname) {
        if (pathname !== '/' && !pathname.startsWith('/api/')) return false;
        answer(req, res, pathname).catch((err) => {
            if (!(err instanceof HttpError)) log(`${req.method} ${pathname} failed: ${err.stack}`);
            if (res.headersSent) { res.destroy(); return; }
            // The rest of a refused upload is not read, so the connection cannot be reused.
            if (!req.complete) res.setHeader('Connection', 'close');
            sendJson(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong. See the log.', fields: err.fields });
        });
        return true;
    }

    async function answer(req, res, pathname) {
        if (!isOwnHost(req.headers.host, streamHost)) {
            throw new HttpError(403, 'Open this page by IP address, or by the name set in STREAM_HOST.');
        }
        if (req.method !== 'GET' && !isSameOrigin(req)) throw new HttpError(403, 'Requests from other websites are refused.');
        const route = `${req.method} ${pathname}`;
        if (!Object.hasOwn(routes, route)) throw new HttpError(404, 'Not found.');
        await routes[route](req, res);
    }

    return { handle };
}
