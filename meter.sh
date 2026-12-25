#!/bin/bash
# Live input level meter, to measure the noise floor and choose THRESHOLD.
# Measures exactly like roon-connect-stream.sh (1 second RMS on MONITOR_DEV), so it can run
# next to the service. Stop with Ctrl-C for a summary.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_FILE="${CONFIG_FILE:-$SCRIPT_DIR/.env}"

if [ ! -f "$CONFIG_FILE" ]; then
    echo "Missing config file: $CONFIG_FILE" >&2
    exit 1
fi

# shellcheck disable=SC1090
. "$CONFIG_FILE"
# shellcheck source=audio-level.sh
. "$SCRIPT_DIR/audio-level.sh"

for var in MONITOR_DEV THRESHOLD; do
    if [ -z "${!var:-}" ]; then
        echo "Missing required variable in $CONFIG_FILE: $var" >&2
        exit 1
    fi
done

BAR_MIN=-80 # dB at the left end of the bar
BAR_WIDTH=40 # characters, 2 dB each

if [ -t 1 ]; then
    GREEN=$'\e[32m' RESET=$'\e[0m' CLEAR=$'\e[K'
else
    GREEN="" RESET="" CLEAR=""
fi

COUNT=0 SUM=0 MIN="" MAX=""

bar_pos() {
    local pos=$(( ($1 - BAR_MIN) * BAR_WIDTH / -BAR_MIN ))
    (( pos < 0 )) && pos=0
    (( pos > BAR_WIDTH )) && pos=$BAR_WIDTH
    echo "$pos"
}

draw_bar() {
    local level_pos threshold_pos bar="" i
    level_pos=$(bar_pos "$1")
    threshold_pos=$(bar_pos "$THRESHOLD")
    for (( i = 0; i < BAR_WIDTH; i++ )); do
        if (( i == threshold_pos )); then bar+="|"
        elif (( i < level_pos )); then bar+="#"
        else bar+="."
        fi
    done
    echo "$bar"
}

summary() {
    echo
    echo
    if (( COUNT == 0 )); then
        echo "No readings."
        exit 0
    fi
    echo "Readings:  $COUNT (1 s each)"
    echo "Level:     min ${MIN} dB  max ${MAX} dB  avg $(( SUM / COUNT )) dB"
    echo "THRESHOLD: ${THRESHOLD} dB"
    echo "If this was silence (needle lifted or between tracks), set THRESHOLD a few dB"
    echo "above max, e.g. $(( MAX + 6 )), in $CONFIG_FILE and restart: systemctl restart auto-stream"
    exit 0
}

trap summary SIGINT SIGTERM

echo "Device: $MONITOR_DEV   THRESHOLD: ${THRESHOLD} dB (|)   bar: ${BAR_MIN}..0 dB   Ctrl-C to stop"

while true; do
    DB=$(check_audio_level "$MONITOR_DEV")

    if [ "$DB" -le -100 ]; then
        printf '\r%s%s' "no signal (capture failed or digital silence)" "$CLEAR"
        sleep 1 # arecord may fail at once; do not spin
        continue
    fi

    (( COUNT += 1, SUM += DB ))
    if [ -z "$MIN" ] || (( DB < MIN )); then MIN=$DB; fi
    if [ -z "$MAX" ] || (( DB > MAX )); then MAX=$DB; fi

    if (( DB > THRESHOLD )); then
        STATE="${GREEN}above${RESET}"
    else
        STATE="below"
    fi

    printf '\r[%s] %4d dB  %s  min %d max %d avg %d%s' \
        "$(draw_bar "$DB")" "$DB" "$STATE" "$MIN" "$MAX" $(( SUM / COUNT )) "$CLEAR"
done
