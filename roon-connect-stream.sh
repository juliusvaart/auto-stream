#!/bin/bash

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# node-roon-api keeps its pairing and settings in config.json in the working directory.
cd "$SCRIPT_DIR" || exit 1
CONFIG_FILE="${CONFIG_FILE:-$SCRIPT_DIR/.env}"

if [ ! -f "$CONFIG_FILE" ]; then
    echo "Missing config file: $CONFIG_FILE" >&2
    exit 1
fi

# shellcheck disable=SC1090
. "$CONFIG_FILE"

required_vars=(
    STREAM_DEV
    MONITOR_DEV
    THRESHOLD
    CHECK_INTERVAL
    SILENCE_TIMEOUT
)

for var in "${required_vars[@]}"; do
    if [ -z "${!var:-}" ]; then
        echo "Missing required variable in $CONFIG_FILE: $var" >&2
        exit 1
    fi
done

# For the web interface in the helper: where to save settings, and whom to signal.
export CONFIG_FILE SUPERVISOR_PID=$$

STREAM_ACTIVE=false
SILENCE_COUNT=0
ROON_HELPER_PID=""

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') - $1"
}

vlog() {
    [ "${VERBOSE:-false}" = "true" ] && echo "$(date '+%Y-%m-%d %H:%M:%S') - $1"
}

# shellcheck source=audio-level.sh
. "$SCRIPT_DIR/audio-level.sh"

start_stream() {
    if [ "$STREAM_ACTIVE" = "false" ]; then
        log "Starting stream..."
        kill -USR1 "$ROON_HELPER_PID"
        STREAM_ACTIVE=true
        SILENCE_COUNT=0
        log "✓ Stream started"
    fi
}

stop_stream() {
    if [ "$STREAM_ACTIVE" = "true" ]; then
        kill -USR2 "$ROON_HELPER_PID"
        log "✓ Stopped stream after ${SILENCE_COUNT}s of silence"
        STREAM_ACTIVE=false
        SILENCE_COUNT=0
    fi
}

# SIGHUP: the web interface saved new settings.
reload_config() {
    # shellcheck disable=SC1090
    . "$CONFIG_FILE"
    log "Settings reloaded (threshold ${THRESHOLD}dB, check every ${CHECK_INTERVAL}s, stop after ${SILENCE_TIMEOUT}s)"
}

# SIGUSR1: start requested in the web interface. The stream may have been stopped by hand
# while STREAM_ACTIVE is still true, so always signal the helper.
manual_start() {
    log "Start requested in the web interface"
    STREAM_ACTIVE=false
    start_stream
}

# Sleeps until the next check, but returns at once on a signal or when the helper exits.
wait_for_next_check() {
    kill -0 "$ROON_HELPER_PID" 2>/dev/null || return
    sleep "$CHECK_INTERVAL" &
    wait -n $! "$ROON_HELPER_PID"
}

start_roon_helper() {
    export MONITOR_DEV THRESHOLD CHECK_INTERVAL SILENCE_TIMEOUT
    export STREAM_DEV STREAM_HOST HTTP_PORT ROON_EXTENSION_ID ROON_DISPLAY_NAME ROON_DISPLAY_LINE2 VERBOSE
    export OUTPUT AIRPLAY_OUTPUT AIRPLAY_VOLUME BLUETOOTH_DEVICE BLUETOOTH_VOLUME
    # No subshell: $! must be node itself, or the USR1/USR2 signals miss it.
    node roon-stream-helper.mjs &
    ROON_HELPER_PID=$!
    log "Started Roon helper (PID: $ROON_HELPER_PID)"
}

cleanup() {
    log "Shutting down..."
    stop_stream
    if [ -n "$ROON_HELPER_PID" ]; then
        kill "$ROON_HELPER_PID" 2>/dev/null
        wait "$ROON_HELPER_PID" 2>/dev/null
    fi
    exit 0
}

trap cleanup SIGTERM SIGINT EXIT
trap reload_config SIGHUP
trap manual_start SIGUSR1

log "=========================================="
log "Platenspeler Auto-Stream"
log "=========================================="
log "Source: $STREAM_DEV"
log "Monitor: $MONITOR_DEV (dsnoop)"
log "Output: ${OUTPUT:-roon}"
log "HTTP port: ${HTTP_PORT:-4567}"
log "Roon extension: ${ROON_DISPLAY_NAME:-Platenspeler Auto-Stream}"
log "Web interface: http://$(hostname)/"
log "Threshold: ${THRESHOLD}dB"
log "Check interval: ${CHECK_INTERVAL}s"
log "Stop after: ${SILENCE_TIMEOUT}s silence"
log "=========================================="

start_roon_helper
sleep 2

log "Testing monitor device..."
TEST_LEVEL=$(check_audio_level "$MONITOR_DEV")
log "Initial level: ${TEST_LEVEL}dB"

while true; do
    if ! kill -0 "$ROON_HELPER_PID" 2>/dev/null; then
        log "WARNING: Roon helper died — restarting..."
        STREAM_ACTIVE=false
        SILENCE_COUNT=0
        start_roon_helper
        sleep 2
    fi

    DB_INT=$(check_audio_level "$MONITOR_DEV")

    if [ "$STREAM_ACTIVE" = "true" ]; then
        vlog "Streaming - Level: ${DB_INT}dB"

        if [ "$DB_INT" -gt "$THRESHOLD" ]; then
            if [ $SILENCE_COUNT -gt 0 ]; then
                log "Audio resumed"
            fi
            SILENCE_COUNT=0
        else
            ((SILENCE_COUNT += CHECK_INTERVAL))
            vlog "Silence: ${SILENCE_COUNT}s / ${SILENCE_TIMEOUT}s"

            if [ $SILENCE_COUNT -ge $SILENCE_TIMEOUT ]; then
                stop_stream
                log "Listening for audio..."
                continue
            fi
        fi
    else
        vlog "Idle - Level: ${DB_INT}dB"

        if [ "$DB_INT" -gt "$THRESHOLD" ]; then
            log "Audio detected → starting"
            start_stream
        fi

        SILENCE_COUNT=0
    fi

    wait_for_next_check
done
