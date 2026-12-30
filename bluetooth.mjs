// Bluetooth output. BlueZ (bluetoothctl) finds, pairs and connects the speaker; BlueALSA makes
// it available as an ALSA device for aplay.
import { execFile } from 'child_process';
import { promisify, stripVTControlCharacters } from 'util';
import { setTimeout as sleep } from 'timers/promises';

const run = promisify(execFile);
const SCAN_SECONDS = 12;
const NOT_AVAILABLE = 'Bluetooth is not available. Run install.sh, then restart the Pi.';
const AUDIO_SINK = '0000110b-0000-1000-8000-00805f9b34fb';

async function command(bin, args, { seconds = 5, signal } = {}) {
    try {
        const { stdout } = await run(bin, args, { timeout: seconds * 1000, signal });
        return stripVTControlCharacters(stdout);
    } catch (err) {
        if (err.code === 'ENOENT') throw new Error('Bluetooth is not installed. Run install.sh to install it.');
        throw err;
    }
}

const bluetoothctl = (args, options) => command('bluetoothctl', args, options);

export function parseDevices(output) {
    return [...output.matchAll(/^Device ([0-9A-F]{2}(?::[0-9A-F]{2}){5}) (.+)$/gm)].map(([, id, name]) => ({ id, name: name.trim() }));
}

export function parseInfo(output) {
    const is = (property) => new RegExp(`^\\s*${property}: yes$`, 'm').test(output);
    return {
        paired: is('Paired'),
        connected: is('Connected'),
        audio: /^\s*Icon: audio-/m.test(output) || output.includes(AUDIO_SINK),
    };
}

// null when BlueZ does not know the device.
async function info(id) {
    try { return parseInfo(await bluetoothctl(['info', id])); }
    catch (err) {
        if (err.message.startsWith('Bluetooth is not installed')) throw err;
        return null;
    }
}

async function audioDevices(devices) {
    const infos = await Promise.all(devices.map(d => info(d.id)));
    return devices.filter((_, i) => infos[i]?.audio);
}

async function pairedDevices() {
    let output;
    try { output = await bluetoothctl(['devices', 'Paired']); }
    catch (err) {
        if (err.message.startsWith('Bluetooth is not installed')) throw err;
        throw new Error(NOT_AVAILABLE);
    }
    // This is not an error to bluetoothctl.
    if (output.includes('No default controller')) throw new Error(NOT_AVAILABLE);
    return audioDevices(parseDevices(output));
}

export function createBluetooth(env) {
    let playing = null; // { id, pcm }
    let busy = false;   // searching or pairing

    async function exclusively(action) {
        if (busy) throw new Error('Bluetooth is busy. Try again in a moment.');
        busy = true;
        try { return await action(); }
        finally { busy = false; }
    }

    return {
        targetKey: 'BLUETOOTH_DEVICE',
        volumeKey: 'BLUETOOTH_VOLUME',

        devices: pairedDevices,

        // Speakers in pairing mode that are not paired yet.
        scan: () => exclusively(async () => {
            const paired = new Set((await pairedDevices()).map(d => d.id));
            // BR/EDR is classic Bluetooth, which speakers use. It leaves out all LE beacons.
            // With --timeout, bluetoothctl reports errors only in its output.
            const output = await bluetoothctl(['--timeout', String(SCAN_SECONDS), 'scan', 'bredr'], { seconds: SCAN_SECONDS + 5 })
                .catch(() => 'Failed');
            if (output.includes('Failed')) throw new Error('Searching for speakers failed. Restart the Pi if this keeps happening.');
            return audioDevices(parseDevices(await bluetoothctl(['devices'])).filter(d => !paired.has(d.id)));
        }),

        pair: (id) => exclusively(async () => {
            const device = await info(id);
            if (!device) throw new Error('This speaker is out of sight. Put it in pairing mode and search again.');
            try {
                if (!device.paired) {
                    await bluetoothctl(['--agent', 'NoInputNoOutput', 'pair', id], { seconds: 35 });
                }
                await bluetoothctl(['trust', id]);
            } catch {
                throw new Error('Pairing failed. Put the speaker in pairing mode and try again.');
            }
            if (!(await info(id))?.paired) throw new Error('Pairing failed. Put the speaker in pairing mode and try again.');
        }),

        forget: (id) => exclusively(async () => {
            try { await bluetoothctl(['remove', id]); }
            catch { throw new Error('The speaker could not be removed.'); }
        }),

        // Resolves to the speaker's name and the command that takes the audio on stdin.
        async start(signal) {
            const id = env.BLUETOOTH_DEVICE;
            const device = (await pairedDevices()).find(d => d.id === id);
            if (!device) throw new Error('The Bluetooth speaker is not paired any more.');
            playing = { id, pcm: null };
            if (!(await info(id))?.connected) {
                try { await bluetoothctl(['connect', id], { seconds: 20, signal }); }
                catch { throw new Error(`${device.name} does not answer. Is it on and nearby?`); }
            }
            // BlueALSA offers the device a moment after it has connected.
            const suffix = `/dev_${id.replaceAll(':', '_')}/a2dpsrc/sink`;
            for (let attempt = 0; attempt < 20 && !playing.pcm; attempt++) {
                if (attempt) await sleep(500, undefined, { signal });
                const pcms = await command('bluealsa-cli', ['list-pcms'], { signal }).catch(() => '');
                playing.pcm = pcms.split('\n').map(line => line.trim()).find(line => line.endsWith(suffix)) ?? null;
            }
            if (!playing.pcm) throw new Error(`${device.name} is connected, but does not accept audio.`);
            await this.setVolume(env.BLUETOOTH_VOLUME);
            return {
                name: device.name,
                command: ['aplay', ['-q', '-D', `bluealsa:DEV=${id},PROFILE=a2dp`, '-f', 'S16_LE', '-c', '2', '-r', '44100', '-t', 'raw']],
            };
        },

        // Disconnects, so that the speaker is free for another device.
        async stop() {
            if (!playing) return;
            const { id } = playing;
            playing = null;
            await bluetoothctl(['disconnect', id]);
        },

        async setVolume(volume) {
            // BlueALSA counts from 0 to 127.
            if (playing?.pcm) await command('bluealsa-cli', ['volume', playing.pcm, String(Math.round(volume * 1.27))]);
        },
    };
}
