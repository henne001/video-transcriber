#!/bin/sh
# Prepare a virtual screen and a silent virtual speaker, then run the app as a normal user.
set -eu

if [ "$(id -u)" = 0 ]; then
    # Write files as the owner of the transcripts folder, so they are yours on the host.
    uid=$(stat -c %u /transcripts); gid=$(stat -c %g /transcripts)
    if [ "$uid" = 0 ]; then uid=1000; gid=1000; chown 1000:1000 /transcripts 2>/dev/null || true; fi
    getent group "$gid" >/dev/null || groupadd -g "$gid" app
    getent passwd "$uid" >/dev/null || useradd -u "$uid" -g "$gid" -M -d /tmp/home app
    mkdir -p /tmp/home /tmp/run /work /tmp/.X11-unix
    chmod 1777 /tmp/.X11-unix
    chown -R "$uid:$gid" /profile /tmp/home /tmp/run /work
    chmod 700 /profile /tmp/run
    export HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/run
    exec gosu "$uid:$gid" "$0" "$@"
fi

export DISPLAY=:99
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
i=0; while [ ! -S /tmp/.X11-unix/X99 ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
openbox >/dev/null 2>&1 &
# Only the app itself can reach the screen: it listens on localhost inside the container.
x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -nopw -quiet -noxdamage >/dev/null 2>&1 &

rm -rf "$XDG_RUNTIME_DIR/pulse"
pulseaudio --daemonize=yes --exit-idle-time=-1 -n \
    --load="module-native-protocol-unix" \
    --load="module-null-sink sink_name=capture rate=48000" 2>/dev/null
pactl set-default-sink capture

exec node server.mjs
