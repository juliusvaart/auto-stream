#!/bin/bash
# Installs Platenspeler Auto-Stream on a Raspberry Pi (Debian / Raspberry Pi OS).
# Run as root from the cloned repository:  ./install.sh
# Safe to run again: an existing .env is kept (except STREAM_HOST, which it asks for), an existing /etc/asound.conf is backed up.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
SERVICE_FILE=/etc/systemd/system/auto-stream.service
NODE_MAJOR_MIN=18
NODESOURCE_MAJOR=22

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

log()  { echo -e "${GREEN}[install]${NC} $1"; }
warn() { echo -e "${YELLOW}[warn]${NC} $1"; }
err()  { echo -e "${RED}[error]${NC} $1" >&2; exit 1; }

# Installs packages, /etc/asound.conf and a systemd service.
[ "$(id -u)" -eq 0 ] || err "Must be run as root"
command -v apt-get >/dev/null || err "apt-get not found — this script is for Debian / Raspberry Pi OS"

# Interactive questions only when someone is at the terminal; otherwise take the defaults.
ask() {
    local prompt="$1" default="$2" reply=""
    if [ -t 0 ]; then read -rp "$prompt [$default]: " reply; fi
    echo "${reply:-$default}"
}

# ── Packages ──────────────────────────────────────────────────────────────────

log "Installing packages..."
apt-get update -q
apt-get install -y alsa-utils sox ffmpeg bc curl git ca-certificates

# ── AirPlay and Bluetooth ─────────────────────────────────────────────────────

# Both are optional outputs: when an installation fails, streaming to Roon still works.
if command -v owntone >/dev/null; then
    log "OwnTone (AirPlay) already installed"
else
    log "Installing OwnTone (AirPlay)..."
    # shellcheck source=/dev/null
    CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
    OWNTONE_REPO=https://raw.githubusercontent.com/owntone/owntone-apt/refs/heads/master/repo/rpi
    if apt-get install -y gnupg \
        && curl -fsSL "$OWNTONE_REPO/owntone.gpg" | gpg --dearmor --yes -o /usr/share/keyrings/owntone-archive-keyring.gpg \
        && curl -fsSL "$OWNTONE_REPO/owntone-$CODENAME.list" -o /etc/apt/sources.list.d/owntone.list \
        && apt-get update -q && apt-get install -y owntone; then
        mkdir -p /srv/music # OwnTone's default music directory
        systemctl restart owntone
    else
        warn "OwnTone not installed — AirPlay is not available"
    fi
fi

NEEDS_REBOOT=false
log "Installing Bluetooth audio..."
dpkg -s bluez-firmware >/dev/null 2>&1 || NEEDS_REBOOT=true # the chip loads it at boot
if apt-get install -y bluez bluez-firmware bluez-alsa-utils libasound2-plugin-bluez; then
    # Plays audio from phones on the Pi itself; only sending to a speaker is needed.
    systemctl disable --now bluealsa-aplay 2>/dev/null || true
else
    NEEDS_REBOOT=false
    warn "Bluetooth packages not installed — Bluetooth is not available"
fi

# ── Node.js ───────────────────────────────────────────────────────────────────

NODE_MAJOR=0
if command -v node >/dev/null; then
    NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
fi

if [ "$NODE_MAJOR" -ge "$NODE_MAJOR_MIN" ]; then
    log "Node.js $(node -v) already installed"
else
    log "Installing Node.js $NODESOURCE_MAJOR (NodeSource)..."
    curl -fsSL "https://deb.nodesource.com/setup_${NODESOURCE_MAJOR}.x" | bash -
    apt-get install -y nodejs
fi

# ── Node dependencies ─────────────────────────────────────────────────────────

log "Installing Node.js dependencies..."
(cd "$SCRIPT_DIR" && npm install --omit=dev --no-audit --no-fund)

# ── ALSA ──────────────────────────────────────────────────────────────────────

if [ -f /etc/asound.conf ] && ! cmp -s "$SCRIPT_DIR/asound.conf" /etc/asound.conf; then
    BACKUP="/etc/asound.conf.bak-$(date +%Y%m%d-%H%M%S)"
    cp /etc/asound.conf "$BACKUP"
    warn "Existing /etc/asound.conf backed up to $BACKUP"
fi
log "Installing /etc/asound.conf..."
cp "$SCRIPT_DIR/asound.conf" /etc/asound.conf

# ── PGA gain (HiFiBerry ADC) ──────────────────────────────────────────────────

if PGA_INFO="$(amixer -c 0 sget 'PGA Gain Left' 2>/dev/null)"; then
    # Depending on the driver the control is a list ('12.0dB') or a number (24 = 12dB).
    PGA_CURRENT="$(sed -nE "s/^ *Item0: '(-?[0-9.]+)dB'/\1/p" <<< "$PGA_INFO")"
    echo -e "${CYAN}PGA Gain sets the ADC input level. 12dB suits most record players.${NC}"
    if [ -n "$PGA_CURRENT" ]; then
        PGA_GAIN="$(ask "PGA Gain in dB, -12 to 40" "$PGA_CURRENT")"
        # The list has one decimal: 12 is '12.0dB'.
        [[ "$PGA_GAIN" =~ ^-?[0-9]+(\.[0-9])?$ ]] && PGA_GAIN="$(LC_ALL=C printf '%.1fdB' "$PGA_GAIN")"
    else
        PGA_GAIN="$(ask "PGA Gain value" 24)"
    fi
    if amixer -c 0 -- sset 'PGA Gain Left' "$PGA_GAIN" >/dev/null && amixer -c 0 -- sset 'PGA Gain Right' "$PGA_GAIN" >/dev/null; then
        alsactl store 2>/dev/null || true
        log "PGA Gain set to $PGA_GAIN and saved"
    else
        warn "Could not set PGA Gain to '$PGA_GAIN' — set it on the settings page"
    fi
else
    warn "No 'PGA Gain' control on card 0 — skipping (not a HiFiBerry ADC, or the card is not configured)"
fi

# ── Network name ──────────────────────────────────────────────────────────────

# The system host name is also what the Pi registers with the router (DHCP) and as .local.
OLD_NAME="$(hostname -s)"
echo -e "${CYAN}Name of this Pi on the network. Changing it changes the system host name.${NC}"
PI_NAME="$(ask "Name" "$OLD_NAME")"
[[ "$PI_NAME" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] \
    || err "Invalid name '$PI_NAME' — use only letters, digits and hyphens"

if [ "$PI_NAME" != "$OLD_NAME" ]; then
    echo "$PI_NAME" > /etc/hostname
    if grep -qE '^127\.0\.1\.1[[:space:]]' /etc/hosts; then
        sed -i -E "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1 $PI_NAME/" /etc/hosts
    else
        echo "127.0.1.1 $PI_NAME" >> /etc/hosts
    fi
    hostname "$PI_NAME"
    systemctl try-restart avahi-daemon 2>/dev/null || true
    log "Host name changed from $OLD_NAME to $PI_NAME"
fi

# ── .env ──────────────────────────────────────────────────────────────────────

if [ -f "$ENV_FILE" ]; then
    log "Keeping existing $ENV_FILE (only STREAM_HOST can change)"
else
    log "Creating $ENV_FILE from .env.example..."
    cp "$SCRIPT_DIR/.env.example" "$ENV_FILE"
fi

# Propose the current value, moved along when the Pi was renamed.
STREAM_HOST="$(sed -nE 's/^STREAM_HOST=([^[:space:]#]*).*/\1/p' "$ENV_FILE" | tail -n 1 | tr -d "\"'")"
case "$STREAM_HOST" in
    "") STREAM_HOST="$PI_NAME.local" ;;
    "$OLD_NAME".*) STREAM_HOST="$PI_NAME.${STREAM_HOST#*.}" ;;
esac

# Roon Server 2.75+ refuses stream URLs with a local IP, so Roon needs a name for
# this Pi. Roon in Docker usually cannot resolve .local; the router's name (.lan) works.
echo -e "${CYAN}Roon fetches the audio from this Pi by name, not by IP address.${NC}"
echo -e "${CYAN}Use a name the Roon Core can resolve. For Roon in Docker, check with:${NC}"
echo -e "${CYAN}  docker exec <roon-container> getent hosts $PI_NAME.lan${NC}"
STREAM_HOST="$(ask "Stream host name" "$STREAM_HOST")"
[[ "$STREAM_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || err "Invalid stream host name '$STREAM_HOST'"
if grep -q '^STREAM_HOST=' "$ENV_FILE"; then
    sed -i -E "s/^STREAM_HOST=[^[:space:]#]*/STREAM_HOST=$STREAM_HOST/" "$ENV_FILE"
else
    echo "STREAM_HOST=$STREAM_HOST" >> "$ENV_FILE"
fi
log "STREAM_HOST set to $STREAM_HOST"

# ── systemd service ───────────────────────────────────────────────────────────

log "Installing auto-stream service..."
chmod +x "$SCRIPT_DIR/roon-connect-stream.sh" "$SCRIPT_DIR/meter.sh"
# The unit in the repo assumes /root/auto-stream; point it at this checkout.
sed "s|/root/auto-stream|$SCRIPT_DIR|g" "$SCRIPT_DIR/auto-stream.service" > "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable auto-stream
systemctl restart auto-stream
sleep 2

# ── Done ──────────────────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════"
log "Install complete"
echo "══════════════════════════════════════════"
echo ""
echo "  auto-stream: $(systemctl is-active auto-stream || true)"
echo "  settings:    http://$(hostname -I | awk '{print $1}')/"
echo "  config:      $ENV_FILE"
echo "  logs:        journalctl -u auto-stream -f"
echo ""
echo "  Next: in Roon open Settings → Extensions, enable the extension"
echo "  and choose the zone to stream to, there or on the settings page."
echo "  Or choose an AirPlay or Bluetooth speaker on the settings page."
if $NEEDS_REBOOT; then
    echo ""
    warn "Restart the Pi once (reboot) before you use Bluetooth"
fi
echo ""
