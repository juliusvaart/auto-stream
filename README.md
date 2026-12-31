# Platenspeler Auto-Stream

Detects audio from a record player via ALSA and streams it to Roon (via the AudioInput API), to an
AirPlay speaker or to a Bluetooth speaker.

## How it works

1. `roon-connect-stream.sh` monitors the audio level on the ALSA monitor device
2. When audio is detected above threshold it sends `SIGUSR1` to `roon-stream-helper.mjs`, which starts streaming to the chosen output: a Roon AudioInput session, AirPlay or Bluetooth
3. When silence persists for `SILENCE_TIMEOUT` seconds it sends `SIGUSR2` to stop the stream

## Quick install

On the Pi, as root:

```bash
git clone https://github.com/juliusvaart/auto-airplay.git /root/auto-stream
cd /root/auto-stream
./install.sh
```

`install.sh` installs the packages, OwnTone (AirPlay), Bluetooth audio, Node.js and the Node
dependencies, copies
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
- output: Roon, AirPlay or Bluetooth, with the zone or the speaker and its volume
- name, second line and artwork in Roon
- silence timeout, check interval, `STREAM_HOST`, verbose logging, and the log

The page follows the light or dark mode of the device.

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

## Outputs

One output is active at a time. Switching during playback moves the stream.

**Roon** fetches the audio from this Pi. See the end of this README for enabling the extension.

**AirPlay** goes through [OwnTone](https://owntone.github.io/owntone-server/), which must run on
this Pi. The helper creates a pipe in `auto-stream/` in OwnTone's music directory and plays it on
the chosen speaker. While a record plays, it takes over OwnTone's queue and speaker selection.
A speaker that asks for a code (such as an Apple TV) must be verified once in OwnTone's own web
interface, `http://<address of the Pi>:3689/`.

**Bluetooth** uses BlueZ and [BlueALSA](https://github.com/arkq/bluez-alsa). Pair a speaker on the
settings page. The Pi connects when a record starts and disconnects after the silence timeout, so
other devices can use the speaker. After the first installation, restart the Pi once: the Bluetooth
chip loads its firmware at boot.

When a speaker is off or out of reach, the helper tries again every 5 seconds while the record plays.

## System packages

```bash
# Audio capture and processing
sudo apt install -y alsa-utils sox ffmpeg bc

# Bluetooth output (optional; restart the Pi afterwards)
sudo apt install -y bluez bluez-firmware bluez-alsa-utils libasound2-plugin-bluez

# AirPlay output (optional): OwnTone, see https://github.com/owntone/owntone-apt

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

## Case

A 3D-printed case for the Raspberry Pi 4 with the HiFiBerry DAC+ ADC Pro and a 40 mm fan. It has
three parts: a base, a front panel and a lid.

- [`case/case.3mf`](case/case.3mf): the three parts laid out for printing, for Bambu Studio or OrcaSlicer
- [`case/case.step`](case/case.step): the CAD model, for changing the design

### Printing

Print in PETG, without supports. The three parts take about 95 cm³ of material in total if printed
solid. The 3MF is set up for an Elegoo Centauri Carbon 2 with a 0.4 mm nozzle, 0.2 mm layers,
6 walls and 20% infill. For another printer, select your own printer profile.

### Parts

| Qty | Part | Notes |
|---|---|---|
| 1 | Raspberry Pi 4 | Heatsink no higher than about 7 mm |
| 1 | HiFiBerry DAC+ ADC Pro | |
| 4 | M2.5 x 12 mm standoff, female thread | HiFiBerry supplies four |
| 1 | Noctua NF-A4x20 5V | The 3-pin version |
| 2 | Dupont wire | For 5V and GND |
| 1 | microSD card | |
| 1 | USB-C power supply for the Pi 4 | 5V, 3A |

Screws:

| Qty | Size | For |
|---|---|---|
| 8 | M3x10 | Lid (4) and front panel (4) |
| 4 | M2.5x12 | From below, through the base and the Pi into the standoffs |
| 4 | M2.5x6 | HiFiBerry onto the standoffs; check whether yours came with them |
| 4 | Fan screw | Supplied with the fan |

Tools: screwdrivers for M2.5 and M3, and a multimeter.

### Assembly

1. Screw the fan to the rear wall, with the airflow arrow pointing out of the case.
2. Press the HiFiBerry onto the Pi with the standoffs in between, and fasten it with the M2.5x6 screws.
3. Slide the boards into the base from the front, and fasten them from below with the M2.5x12 screws.
4. Route the fan cable through the cut-out in the inner wall.
5. Power the Pi and find 5V and GND with the multimeter. Unplug the power, then connect red to 5V
   and black to GND. Insulate the yellow wire; it is not used.
6. Screw on the front panel, then the lid. Turn the M3 screws in slowly: they cut their own thread
   in the plastic.
7. Insert the microSD card through the side, last of all.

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
├── roon-stream-helper.mjs    # Node.js: the stream to the chosen output, and HTTP server
├── dhcp-name.mjs            # Keeps the Pi's name known to the router
├── airplay.mjs               # AirPlay output (OwnTone)
├── bluetooth.mjs             # Bluetooth output (BlueZ, BlueALSA)
├── web-ui.mjs                # Web interface: page, API, live level
├── settings.mjs              # Validates settings and writes .env
├── web/index.html            # The page itself
├── platenspeler.png          # Default artwork shown in Roon
├── artwork.custom            # Uploaded artwork (not in repo)
├── case/                     # 3D-printed case: 3MF to print, STEP to edit
├── test/                     # Run with: npm test
├── LICENSE                   # GNU GPL, version 3
└── package.json
```

## Authorising the extension in Roon

After starting the service, open Roon → **Settings → Extensions** and enable **Record player**. Then set the target zone in the extension settings.

## License

Copyright (C) 2026 Julius van der Vaart

This project, including the case design, is free software: you can redistribute it and/or modify it
under the terms of the GNU General Public License as published by the Free Software Foundation,
either version 3 of the License, or (at your option) any later version. It comes without any
warranty. See [LICENSE](LICENSE) for the full text.
