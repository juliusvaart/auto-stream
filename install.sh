#!/bin/bash
# Installs Platenspeler Auto-Stream on a Raspberry Pi (Debian / Raspberry Pi OS).
# Run as root from the cloned repository:  ./install.sh
# Safe to run again: existing .env is kept, an existing /etc/asound.conf is backed up.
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

if amixer -c 0 sget 'PGA Gain Left' >/dev/null 2>&1; then
    echo -e "${CYAN}PGA Gain sets the ADC input level. 24 (= 12dB) suits most record players.${NC}"
    PGA_GAIN="$(ask "PGA Gain value" 24)"
    if amixer -c 0 set 'PGA Gain Left' "$PGA_GAIN" >/dev/null && amixer -c 0 set 'PGA Gain Right' "$PGA_GAIN" >/dev/null; then
        alsactl store 2>/dev/null || true
        log "PGA Gain set to $PGA_GAIN and saved"
    else
        warn "Could not set PGA Gain to '$PGA_GAIN' — set it later: amixer -c 0 set 'PGA Gain Left' 24"
    fi
else
    warn "No 'PGA Gain' control on card 0 — skipping (not a HiFiBerry ADC, or the card is not configured)"
fi

# ── .env ──────────────────────────────────────────────────────────────────────

if [ -f "$ENV_FILE" ]; then
    log "Keeping existing $ENV_FILE"
else
    log "Creating $ENV_FILE from .env.example..."
    cp "$SCRIPT_DIR/.env.example" "$ENV_FILE"

    # Roon Server 2.75+ refuses stream URLs with a local IP, so Roon needs a name for
    # this Pi. Roon in Docker usually cannot resolve .local; the router's name (.lan) works.
    echo -e "${CYAN}Roon fetches the audio from this Pi by name, not by IP address.${NC}"
    echo -e "${CYAN}Use a name the Roon Core can resolve. For Roon in Docker, check with:${NC}"
    echo -e "${CYAN}  docker exec <roon-container> getent hosts $(hostname).lan${NC}"
    STREAM_HOST="$(ask "Stream host name" "$(hostname).local")"
    sed -i "s|^STREAM_HOST=.*|STREAM_HOST=$STREAM_HOST|" "$ENV_FILE"
    log "STREAM_HOST set to $STREAM_HOST"
fi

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
echo "  config:      $ENV_FILE"
echo "  logs:        journalctl -u auto-stream -f"
echo ""
echo "  Next: in Roon open Settings → Extensions, enable the extension"
echo "  and choose the zone to stream to."
echo ""
