#!/usr/bin/env bash
set -euo pipefail

# Container-safe Wayland-native Chromium wrapper (Cloudron containers run without unprivileged userns).
FLAGS=(
  --no-sandbox
  --disable-dev-shm-usage
  --ozone-platform-hint=auto
  --enable-features=UseOzonePlatform,WaylandWindowDecorations
  --no-first-run
  --no-default-browser-check
)

# Keep a bare launcher click separate from the saved profile and its keyring.
# Explicit Chromium arguments and the opt-in profile setting retain normal behaviour.
if [ "$#" -eq 0 ] && [ -n "${XDG_RUNTIME_DIR:-}" ] && [ "${KERNDESK_CHROMIUM_PROFILE:-}" != persistent ]; then
  FLAGS+=(--guest "--user-data-dir=$XDG_RUNTIME_DIR/chromium-guest")
fi

# Avoid GPU command-buffer errors on CPU-only Cloudron servers without a writable DRI render node.
HAS_GPU=0
for node in /dev/dri/renderD*; do
  if [ -c "${node}" ] && [ -r "${node}" ] && [ -w "${node}" ]; then
    HAS_GPU=1
    break
  fi
done
if [ "${HAS_GPU}" = "0" ]; then
  FLAGS+=(--disable-gpu --disable-gpu-compositing)
fi

if [ -x /usr/bin/chromium ]; then
  exec /usr/bin/chromium "${FLAGS[@]}" "$@"
elif [ -x /usr/bin/google-chrome-stable ]; then
  exec /usr/bin/google-chrome-stable "${FLAGS[@]}" "$@"
else
  echo "No Chromium/Chrome binary installed." >&2
  exit 127
fi
