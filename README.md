# Platenspeler Auto-Stream

Detects audio from a record player via ALSA and streams it to Roon via the AudioInput API.

## How it works

1. `roon-connect-stream.sh` monitors the audio level on the ALSA monitor device
2. When audio is detected above threshold it sends `SIGUSR1` to `roon-stream-helper.mjs`, which starts a Roon AudioInput session and begins streaming
3. When silence persists for `SILENCE_TIMEOUT` seconds it sends `SIGUSR2` to stop the session

## Quick install

On the Pi, as root:

```bash
git clone https://github.com/juliusvaart/auto-airplay.git /root/auto-stream
cd /root/auto-stream
./install.sh
```

`install.sh` installs the packages, Node.js and the Node dependencies, copies
`asound.conf` to `/etc/asound.conf` (an existing one is backed up), sets the HiFiBerry PGA
gain, asks for the Pi's name on the network and for `STREAM_HOST`, creates `.env` from
`.env.example` (in an existing `.env` only `STREAM_HOST` can change) and installs, enables and
starts the systemd service. It is safe to run again, for example to change the name: a new name
becomes the system host name, and is proposed for `STREAM_HOST` too. Then enable the extension in Roon (see the end of this README).

The sections below describe the same steps by hand.

## Web interface

Open `http://<address of the Pi>/` on a phone or computer to change the settings without SSH:

- status, and starting or stopping the stream by hand
- live input level, the threshold, and measuring the noise floor
- input gain (HiFiBerry PGA)
- Roon zone, name, second line and artwork
- silence timeout, check interval, `STREAM_HOST`, verbose logging, and the log

Changes are saved in `.env`. A new name, second line or `STREAM_HOST` interrupts a running stream
for a few seconds; the other settings do not. A stream that was stopped by hand starts again with
the next record after a silence.

The page is on port 80. When another web server on the Pi already uses that port, the stream still
works and the page is only on `HTTP_PORT` (4567), where it is always available too.

There is no password: everyone on the local network can change these settings. Do not expose
port 80 or 4567 to the internet. The page opens by IP address, by the Pi's own host name (also with `.local`)
and by the name in `STREAM_HOST`; other names are refused, so that other websites cannot reach it.

`STREAM_DEV`, `MONITOR_DEV`, `HTTP_PORT` and `ROON_EXTENSION_ID` can only be changed in `.env`,
followed by `systemctl restart auto-stream`.

## System packages

```bash
# Audio capture and processing
sudo apt install -y alsa-utils sox ffmpeg bc

# Node.js (v18+ required)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash -
sudo apt install -y nodejs
```

## Node.js dependencies

```bash
cd /root/auto-stream
npm install
```

Dependencies (defined in `package.json`):

| Package | Source |
|---|---|
| `node-roon-api` | `github:roonlabs/node-roon-api` |
| `node-roon-api-audioinput` | `github:roonlabs/node-roon-api-audioinput` |
| `node-roon-api-settings` | `github:roonlabs/node-roon-api-settings` |
| `node-roon-api-status` | `github:roonlabs/node-roon-api-status` |
| `node-roon-api-transport` | `github:roonlabs/node-roon-api-transport` |

## ALSA configuration

Copy `asound.conf` to `/etc/asound.conf`. It sets up a `dsnoop` device so that both the stream and the audio level monitor can read from the same hardware capture device simultaneously.

```bash
sudo cp asound.conf /etc/asound.conf
```

The relevant ALSA device names used in `.env`:

| Device | Purpose |
|---|---|
| `stream` | Main capture device fed to Roon (via ffmpeg → FLAC) |
| `monitor` | Level-monitoring device used by the shell script |

## Configuration

Create `/root/auto-stream/.env`:

```bash
# ALSA devices (as defined in asound.conf)
STREAM_DEV=stream
MONITOR_DEV=monitor

# Audio detection
THRESHOLD=-40          # dB level above which audio is considered playing
CHECK_INTERVAL=5       # seconds between level checks
SILENCE_TIMEOUT=120    # seconds of silence before stopping the stream

# Roon
HTTP_PORT=4567
# Host Roon fetches the stream from (default: <hostname>.local). Must be a name the
# Roon Core can resolve, not an IP: Roon Server 2.75+ refuses local IP stream URLs.
# Roon in Docker usually cannot resolve .local names; use the name your router gives
# the Pi. Check with: docker exec <roon-container> getent hosts platenspeler.lan
STREAM_HOST=platenspeler.lan
ROON_EXTENSION_ID=com.recordplayer.autostream
ROON_DISPLAY_NAME="Record player"

# Logging (set to true to see per-tick level readings)
VERBOSE=false
```

### After a router restart

Many routers forget local names such as `platenspeler.lan` when they restart, until the Pi
renews its DHCP lease hours later. Roon then ends playback at once (`EndedNaturally`, without
an `HTTP GET /stream` in the log). The helper checks the name every minute and renews the lease
itself when the name is gone. This works when `STREAM_HOST` is the Pi's own host name plus the
router's domain, and the router is also the DHCP and DNS server.

## Measuring the noise floor

`meter.sh` shows the input level live, measured the same way as the main loop
(1 second RMS on `MONITOR_DEV`), with `THRESHOLD` marked as `|` in the bar. It can run
while the service runs.

```bash
cd /root/auto-stream
./meter.sh
```

Lift the needle (or let the turntable run between tracks) and watch for a while, then stop
with Ctrl-C. The summary shows min, max and average. Set `THRESHOLD` in `.env` a few dB above
the max noise level, then `systemctl restart auto-stream`.

## Systemd service

```bash
sudo cp auto-stream.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable auto-stream
sudo systemctl start auto-stream
```

View logs:

```bash
journalctl -u auto-stream -f
```

## File layout

```
/root/auto-stream/
├── .env                      # Runtime configuration (not in repo)
├── asound.conf               # Copy to /etc/asound.conf
├── auto-stream.service       # Copy to /etc/systemd/system/
├── install.sh                # Installs everything below in one go
├── roon-connect-stream.sh    # Main shell loop (audio detection)
├── audio-level.sh            # Level measurement shared by the main loop and meter.sh
├── meter.sh                  # Live level meter to choose THRESHOLD
├── roon-stream-helper.mjs    # Node.js Roon + HTTP stream server
├── dhcp-name.mjs            # Keeps the Pi's name known to the router
├── web-ui.mjs                # Web interface: page, API, live level
├── settings.mjs              # Validates settings and writes .env
├── web/index.html            # The page itself
├── platenspeler.png          # Default artwork shown in Roon
├── artwork.custom            # Uploaded artwork (not in repo)
├── test/                     # Run with: npm test
└── package.json
```

## Authorising the extension in Roon

After starting the service, open Roon → **Settings → Extensions** and enable **Record player**. Then set the target zone in the extension settings.
