import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseDevices, parseInfo } from '../bluetooth.mjs';
import { currentSettings, needsRestart, saveSettings, updateEnvText, validateSettings } from '../settings.mjs';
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

test('a value with spaces that lacks its quotes is repaired', () => {
    assert.equal(updateEnvText('ROON_DISPLAY_LINE2=Pro-Ject Debut Carbon    # optional\nVERBOSE=false\n', { ROON_DISPLAY_LINE2: 'Debut' }),
        "ROON_DISPLAY_LINE2='Debut'    # optional\nVERBOSE=false\n");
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
    // From a HiFiBerry DAC+ ADC Pro.
    const list = `Simple mixer control 'PGA Gain Left',0
  Capabilities: enum
  Items: '-12.0dB' '-11.5dB' '0.0dB' '6.0dB'
  Item0: '6.0dB'
`;
    assert.deepEqual(parseGain(list), { min: 0, max: 3, value: 3, labels: ['-12.0dB', '-11.5dB', '0.0dB', '6.0dB'] });
    const number = `  Limits: -24 - 80
  Mono: 24 [46%] [12.00dB]
`;
    assert.deepEqual(parseGain(number), { min: -24, max: 80, value: 24 });
    assert.equal(parseGain(''), null);
});

test('output settings', () => {
    assert.equal(currentSettings({}).OUTPUT, 'roon');
    assert.equal(needsRestart(['OUTPUT', 'AIRPLAY_OUTPUT', 'BLUETOOTH_DEVICE', 'AIRPLAY_VOLUME']), false);
    const valid = { OUTPUT: 'airplay', AIRPLAY_OUTPUT: '242606366019217', BLUETOOTH_DEVICE: '00:13:EF:A0:08:32', BLUETOOTH_VOLUME: '55' };
    assert.deepEqual(validateSettings(valid), { values: valid, errors: {} });
    for (const [key, value] of [['OUTPUT', 'hdmi'], ['AIRPLAY_OUTPUT', '1; id'], ['BLUETOOTH_DEVICE', '00:13:EF:A0:08:32,PROFILE=sco'], ['AIRPLAY_VOLUME', 101]]) {
        assert.ok(validateSettings({ [key]: value }).errors[key], `${key}=${value}`);
    }
});

test('bluetoothctl output', () => {
    assert.deepEqual(parseDevices('Agent registered\nDevice 00:13:EF:A0:08:32 JBL Flip 5\nDevice AA:BB:CC:DD:EE:FF AA-BB-CC-DD-EE-FF\n'), [
        { id: '00:13:EF:A0:08:32', name: 'JBL Flip 5' }, { id: 'AA:BB:CC:DD:EE:FF', name: 'AA-BB-CC-DD-EE-FF' },
    ]);
    assert.deepEqual(parseInfo('Device 00:13:EF:A0:08:32 (public)\n\tIcon: audio-headset\n\tPaired: yes\n\tConnected: no\n'),
        { paired: true, connected: false, audio: true });
    assert.equal(parseInfo('\tIcon: phone\n\tUUID: Audio Source (0000110a-0000-1000-8000-00805f9b34fb)\n').audio, false);
});
