// AirPlay output. OwnTone does the AirPlay part: it finds the speakers, and plays a named pipe
// from its music library that the capture is written to.
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';

const OWNTONE_URL = 'http://localhost:3689';
const PIPE_NAME = 'Record player'; // the title that speakers with a screen show

async function owntone(method, pathname, { query = {}, body } = {}) {
    const url = new URL(pathname, OWNTONE_URL);
    url.search = new URLSearchParams(query);
    let res;
    try {
        res = await fetch(url, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    } catch {
        throw new Error('OwnTone is not running. Run install.sh to install it.');
    }
    if (!res.ok) throw new Error(`OwnTone refused ${method} ${pathname} (${res.status}).`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
}

async function speakers() {
    const { outputs } = await owntone('GET', '/api/outputs');
    return outputs.filter(o => o.type.startsWith('AirPlay'));
}

// The library item of our pipe. Creates the pipe on first use.
async function findPipe() {
    const { directories } = await owntone('GET', '/api/config');
    if (!directories?.length) throw new Error('OwnTone has no music directory. Set one in /etc/owntone.conf.');
    const dir = path.join(directories[0], 'auto-stream');
    const file = path.join(dir, PIPE_NAME);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFIFO()) {
        fs.mkdirSync(dir, { recursive: true });
        if (spawnSync('mkfifo', [file]).status !== 0) throw new Error(`Cannot create the pipe ${file}.`);
        fs.chmodSync(file, 0o666); // OwnTone may run as another user
    }

    const expression = `path is "${file}"`;
    for (let attempt = 0; attempt < 15; attempt++) {
        const { tracks } = await owntone('GET', '/api/search', { query: { type: 'tracks', expression } });
        if (tracks?.items?.length) return { file, uri: tracks.items[0].uri };
        if (attempt === 0) await owntone('PUT', '/api/update');
        await sleep(1000);
    }
    throw new Error('OwnTone does not find the pipe in its music directory.');
}

export function createAirPlay(env) {
    let playing = null; // ID of the speaker in use

    return {
        targetKey: 'AIRPLAY_OUTPUT',
        volumeKey: 'AIRPLAY_VOLUME',

        async devices() {
            return (await speakers()).map(o => ({
                id: o.id,
                name: o.name,
                // Such a speaker first has to be verified in OwnTone's own web interface.
                needsCode: o.needs_auth_key || o.requires_auth || o.has_password,
            }));
        },

        // Resolves to the speaker's name and the command that takes the audio on stdin.
        async start() {
            const id = env.AIRPLAY_OUTPUT;
            const speaker = (await speakers()).find(o => o.id === id);
            if (!speaker) throw new Error('The AirPlay speaker is not on the network.');
            const { file, uri } = await findPipe();
            await owntone('PUT', '/api/outputs/set', { body: { outputs: [id] } });
            playing = id;
            await this.setVolume(env.AIRPLAY_VOLUME);
            // Start before there is audio in the pipe: otherwise OwnTone starts it by itself,
            // and then stops at the first gap.
            await owntone('POST', '/api/queue/items/add', { query: { uris: uri, clear: 'true', playback: 'start' } });
            return { name: speaker.name, command: ['sh', ['-c', 'exec cat > "$1"', 'sh', file]] };
        },

        async stop() {
            if (!playing) return;
            playing = null;
            await owntone('PUT', '/api/player/stop');
            await owntone('PUT', '/api/queue/clear');
        },

        async setVolume(volume) {
            if (playing) await owntone('PUT', '/api/player/volume', { query: { volume, output_id: playing } });
        },

        // Called while streaming. False when playback was stopped at the speaker or in OwnTone.
        async isPlaying() {
            return (await owntone('GET', '/api/player')).state === 'play';
        },
    };
}
