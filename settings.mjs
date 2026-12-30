// The .env settings that the web interface may change: validation and writing.
import fs from 'fs';
import net from 'net';

const integer = (min, max) => (value) => {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Enter a whole number from ${min} to ${max}.`);
    return String(n);
};

const text = (maxLength) => (value) => {
    if (typeof value !== 'string') throw new Error('Enter text.');
    const trimmed = value.trim();
    if (trimmed.length > maxLength) throw new Error(`Use at most ${maxLength} characters.`);
    if (/\p{Cc}/u.test(trimmed)) throw new Error('Use plain text on one line.');
    return trimmed;
};

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function hostname(value) {
    const host = text(253)(value);
    if (host === '') return host;
    if (net.isIP(host)) throw new Error('Enter a name, not an IP address: Roon refuses local IP addresses.');
    if (!HOSTNAME.test(host)) throw new Error('Enter only the host name, for example platenspeler.lan.');
    return host;
}

const oneOf = (...options) => (value) => {
    if (!options.includes(value)) throw new Error(`Choose one of: ${options.join(', ')}.`);
    return value;
};

const matching = (pattern) => (value) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Choose a speaker from the list.');
    return value;
};

function boolean(value) {
    if (typeof value !== 'boolean') throw new Error('Choose on or off.');
    return String(value);
}

// restart: the helper only reads the setting at startup.
// initial: used when the setting is missing from .env or empty.
const FIELDS = {
    THRESHOLD:          { parse: integer(-100, 0) },
    CHECK_INTERVAL:     { parse: integer(1, 60) },
    SILENCE_TIMEOUT:    { parse: integer(5, 3600) },
    VERBOSE:            { parse: boolean },
    OUTPUT:             { parse: oneOf('roon', 'airplay', 'bluetooth'), initial: 'roon' },
    AIRPLAY_OUTPUT:     { parse: matching(/^\d{1,20}$/) }, // OwnTone's ID of the speaker
    AIRPLAY_VOLUME:     { parse: integer(0, 100), initial: '40' },
    BLUETOOTH_DEVICE:   { parse: matching(/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/) },
    BLUETOOTH_VOLUME:   { parse: integer(0, 100), initial: '40' },
    ROON_DISPLAY_NAME:  { parse: text(60), restart: true },
    ROON_DISPLAY_LINE2: { parse: text(60), restart: true },
    STREAM_HOST:        { parse: hostname, restart: true },
};

export function currentSettings(env) {
    return Object.fromEntries(Object.keys(FIELDS).map(key => [key, env[key] || FIELDS[key].initial || '']));
}

// Returns the values as .env strings, and an error message per invalid key.
export function validateSettings(changes) {
    const values = {};
    const errors = {};
    for (const [key, value] of Object.entries(changes)) {
        if (!Object.hasOwn(FIELDS, key)) {
            errors[key] = 'Unknown setting.';
            continue;
        }
        try { values[key] = FIELDS[key].parse(value); }
        catch (err) { errors[key] = err.message; }
    }
    return { values, errors };
}

export function needsRestart(keys) {
    return keys.some(key => FIELDS[key].restart);
}

// Bash sources .env as root: in single quotes nothing in the value is expanded.
function shellQuote(value) {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

// Replaces the value of each key and leaves everything else, comments included, as it is.
export function updateEnvText(content, values) {
    for (const [key, value] of Object.entries(values)) {
        const assignment = new RegExp(
            `^([ \\t]*(?:export[ \\t]+)?${key}=)(?:'[^']*'|"(?:[^"\\\\]|\\\\[^])*"|\\\\[^]|[^\\s'"\\\\])*` +
            // Further words, up to a comment: a value with spaces that lacks its quotes.
            '(?:[ \\t]+[^\\s#]\\S*)*', 'gm');
        let found = false;
        content = content.replace(assignment, (_, start) => {
            found = true;
            return start + shellQuote(value);
        });
        if (!found) {
            if (content && !content.endsWith('\n')) content += '\n';
            content += `${key}=${shellQuote(value)}\n`;
        }
    }
    return content;
}

export function saveSettings(file, values) {
    const target = fs.realpathSync(file);
    const { mode, uid, gid } = fs.statSync(target);
    const content = updateEnvText(fs.readFileSync(target, 'utf8'), values);
    // Write and rename, so the shell never sources a half-written file.
    const tmp = `${target}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chownSync(tmp, uid, gid);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
}
