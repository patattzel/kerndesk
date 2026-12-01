#!/bin/sh
set -eu
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=Hyprland
extra_flags=""
if [ "${LIBGL_ALWAYS_SOFTWARE:-}" = 1 ] || [ "${KERNDESK_HOSTED:-}" = 1 ]; then
    extra_flags="--disable-gpu --disable-gpu-compositing"
fi
# Chromium inside unkernel runs without setuid/userns sandbox and small /dev/shm.
exec /usr/lib/chromium/chromium \
    --ozone-platform=wayland \
    --no-sandbox \
    --disable-gpu-sandbox \
    --disable-dev-shm-usage \
    --no-first-run \
    --no-default-browser-check \
    --disable-sync \
    $extra_flags \
    "$@"
