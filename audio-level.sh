# Sourced by roon-connect-stream.sh and meter.sh, so both measure the level the same way.

# Prints the RMS level of 1 second of audio from ALSA device $1 in whole dB,
# or -100 when nothing could be captured.
check_audio_level() {
    local dev="$1" wav file_size stats rms db
    wav=$(mktemp /tmp/check.XXXXXX.wav) || { echo "-100"; return; }

    arecord -D "$dev" -f cd -d 1 "$wav" 2>/dev/null

    file_size=$(wc -c < "$wav" 2>/dev/null)
    if [ "${file_size:-0}" -lt 50000 ]; then
        rm -f "$wav"
        echo "-100"
        return
    fi

    stats=$(sox "$wav" -n stat 2>&1)
    rms=$(echo "$stats" | grep "RMS.*amplitude" | awk '{print $3}')
    rm -f "$wav"

    if [ -z "$rms" ] || [ "$(echo "$rms > 0" | bc -l 2>/dev/null)" != "1" ]; then
        echo "-100"
        return
    fi

    db=$(echo "20 * l($rms) / l(10)" | bc -l 2>/dev/null)
    printf "%.0f" "$db" 2>/dev/null || echo "-100"
}
