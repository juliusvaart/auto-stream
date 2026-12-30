import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { needsRestart, saveSettings, updateEnvText, validateSettings } from '../settings.mjs';
import { parseGain } from '../web-ui.mjs';

const example = new URL('../.env.example', import.meta.url);

function tempEnv(t, content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stream-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, content, { mode: 0o640 });
    return file;
}

function sourced(file, key) {
    return execFileSync('bash', ['-c', '. "$1"; printf %s "${!2}"', 'bash', file, key], { encoding: 'utf8' });
}

test('values reach bash literally', (t) => {
    const hostile = ["it's", '$(touch pwned)', '`id`', '"; exit 1; "', 'a # b', 'back\\slash', "'; id; '", '$& $1 $$', 'Één naam', ''];
    const file = tempEnv(t, fs.readFileSync(example));
    for (const value of hostile) {
        // Twice: the second write must recognise the quoting of the first.
        for (const line2 of [value, `${value}x`, value]) {
            saveSettings(file, { ROON_DISPLAY_NAME: value, ROON_DISPLAY_LINE2: line2 });
            assert.equal(sourced(file, 'ROON_DISPLAY_NAME'), value);
            assert.equal(sourced(file, 'ROON_DISPLAY_LINE2'), line2);
        }
        assert.equal(sourced(file, 'VERBOSE'), 'false');
    }
});

test('only the value changes', () => {
    const before = fs.readFileSync(example, 'utf8');
    const after = updateEnvText(before, { THRESHOLD: '-35', STREAM_HOST: 'platenspeler.lan' });
    assert.equal(after, before.replace('THRESHOLD=-40', "THRESHOLD='-35'").replace('STREAM_HOST=', "STREAM_HOST='platenspeler.lan'"));
});

test('missing keys are appended, commented-out keys are left alone', () => {
    assert.equal(updateEnvText('#VERBOSE=true\nA=1', { VERBOSE: 'false' }), "#VERBOSE=true\nA=1\nVERBOSE='false'\n");
});

test('the file mode is kept', (t) => {
    const file = tempEnv(t, 'VERBOSE=false\n');
    saveSettings(file, { VERBOSE: 'true' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test('valid settings', () => {
    const { values, errors } = validateSettings({
        THRESHOLD: '-40', CHECK_INTERVAL: 2, SILENCE_TIMEOUT: '60', VERBOSE: true, ROON_DISPLAY_NAME: ' Record player ', STREAM_HOST: 'platenspeler.lan',
    });
    assert.deepEqual(errors, {});
    assert.deepEqual(values, {
        THRESHOLD: '-40', CHECK_INTERVAL: '2', SILENCE_TIMEOUT: '60', VERBOSE: 'true', ROON_DISPLAY_NAME: 'Record player', STREAM_HOST: 'platenspeler.lan',
    });
});

test('invalid settings', () => {
    const invalid = [
        ['THRESHOLD', '5'], ['THRESHOLD', ''], ['THRESHOLD', '-4.5'], ['THRESHOLD', null], ['CHECK_INTERVAL', '0'], ['CHECK_INTERVAL', '$(id)'],
        ['SILENCE_TIMEOUT', '99999'], ['VERBOSE', 'yes'], ['ROON_DISPLAY_NAME', 'a\nb'], ['ROON_DISPLAY_NAME', 'x'.repeat(61)],
        ['STREAM_HOST', '192.168.1.5'], ['STREAM_HOST', 'http://pi.lan'], ['STREAM_HOST', 'pi.lan:4567'], ['STREAM_HOST', '-pi'],
        ['PATH', '/tmp'], ['constructor', 'x'],
    ];
    for (const [key, value] of invalid) {
        const { values, errors } = validateSettings({ [key]: value });
        assert.ok(errors[key], `${key}=${value}`);
        assert.deepEqual(values, {});
    }
});

test('only settings read at startup need a restart', () => {
    assert.equal(needsRestart(['THRESHOLD', 'VERBOSE']), false);
    assert.equal(needsRestart(['THRESHOLD', 'STREAM_HOST']), true);
});

test('gain from amixer', () => {
    assert.deepEqual(parseGain(`Simple mixer control 'PGA Gain Left',0
  Capabilities: volume volume-joined
  Playback channels: Mono
  Capture channels: Mono
  Limits: -24 - 80
  Mono: 24 [46%] [12.00dB]
`), { min: -24, max: 80, value: 24, db: 12 });
    assert.deepEqual(parseGain(`  Limits: Capture 0 - 104
  Front Left: Capture 48 [46%]
`), { min: 0, max: 104, value: 48, db: null });
    assert.equal(parseGain(''), null);
});
