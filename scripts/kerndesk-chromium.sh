#!/usr/bin/env bash
set -euo pipefail

# Container-safe Wayland-native Chromium wrapper (Cloudron containers run without unprivileged userns).
FLAGS=(
  --no-sandbox
  --disable-dev-shm-usage
  --disable-gpu-sandbox
  --ozone-platform-hint=auto
  --enable-features=UseOzonePlatform,WaylandWindowDecorations
  --no-first-run
  --no-default-browser-check
)

if [ -x /usr/bin/chromium ]; then
  exec /usr/bin/chromium "${FLAGS[@]}" "$@"
elif [ -x /usr/bin/google-chrome-stable ]; then
  exec /usr/bin/google-chrome-stable "${FLAGS[@]}" "$@"
else
  echo "No Chromium/Chrome binary installed." >&2
  exit 127
fi
