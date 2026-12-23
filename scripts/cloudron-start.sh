#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${KERNDESK_DATA_DIR:-/app/data}"
RUN_DIR="${KERNDESK_RUN_DIR:-/run/kerndesk}"
SPAWNER_SOCK="${KERNDESK_SPAWNER_SOCKET:-${RUN_DIR}/spawner.sock}"

# Create persistent and ephemeral runtime directories with strict DAC boundaries.
install -d -m 0755 -o root -g root "${DATA_DIR}"
install -d -m 0711 -o root -g root "${DATA_DIR}/users"
install -d -m 0755 -o root -g root "${RUN_DIR}"
install -d -m 0751 -o root -g cloudron "${RUN_DIR}/sockets"
install -d -m 0711 -o root -g root "${RUN_DIR}/runtime"
install -d -m 0700 -o cloudron -g cloudron /tmp/node-compile-cache

# Create default admin-editable config.env on first boot (parsed safely as KEY=VALUE by Node,
# NEVER sourced as shell by root).
if [ ! -f "${DATA_DIR}/config.env" ]; then
  cat > "${DATA_DIR}/config.env" <<'EOF'
# KernDesk optional Cloudron configuration (edit via Cloudron File Manager and restart).
# Values set via `cloudron env set` take precedence over defaults below.
#
# Compositor preference: auto | labwc | hyprland
#   auto     = Hyprland when a GPU (/dev/dri/renderD*) is attached, otherwise labwc (pixman 60 FPS)
#   labwc    = Ultra-fast CPU-friendly Omarchy 4.6 Studio desktop (60 FPS on any VPS)
#   hyprland = Full Omarchy 4.6 Hyprland tiling + Quickshell (falls back to labwc if unavailable)
KERNDESK_COMPOSITOR=auto
KERNDESK_DEFAULT_THEME=tokyo-night
KERNDESK_IDLE_TIMEOUT_MINUTES=20
KERNDESK_FRAMERATE=60
KERNDESK_VIDEO_CRF=22
EOF
  chown cloudron:cloudron "${DATA_DIR}/config.env"
  chmod 0644 "${DATA_DIR}/config.env"
fi

# Pre-create the SHA-256 API token store owned exclusively by the unprivileged `cloudron`
# gateway (`0600`) so `DATA_DIR` itself can remain `0755 root:root` (protecting `users.json`).
if [ ! -f "${DATA_DIR}/tokens.json" ]; then
  printf '{"version":1,"tokens":[]}\n' > "${DATA_DIR}/tokens.json"
fi
chown cloudron:cloudron "${DATA_DIR}/tokens.json"
chmod 0600 "${DATA_DIR}/tokens.json"

export KERNDESK_DATA_DIR="${DATA_DIR}"
export KERNDESK_RUN_DIR="${RUN_DIR}"
export KERNDESK_SPAWNER_SOCKET="${SPAWNER_SOCK}"
export KERNDESK_CONFIG_FILE="${DATA_DIR}/config.env"

if [ "${CLOUDRON:-}" = "1" ]; then
  export HOST="${HOST:-0.0.0.0}"
fi

# Start the minimal privileged session spawner daemon (Unix socket only, no network listeners).
/usr/bin/node /app/code/dist/server/spawner-daemon.js &
SPAWNER_PID=$!

cleanup() {
  if kill -0 "${SPAWNER_PID}" 2>/dev/null; then
    kill -TERM "${SPAWNER_PID}" 2>/dev/null || true
    wait "${SPAWNER_PID}" 2>/dev/null || true
  fi
}
trap cleanup TERM INT EXIT

# Wait until the spawner Unix socket is ready before exposing HTTP port 3000.
for _ in $(seq 1 50); do
  if [ -S "${SPAWNER_SOCK}" ]; then
    break
  fi
  if ! kill -0 "${SPAWNER_PID}" 2>/dev/null; then
    echo "[kerndesk] Spawner daemon exited unexpectedly during startup." >&2
    exit 1
  fi
  sleep 0.1
done

# Drop all privileges to unprivileged `cloudron` user for the public HTTP/WS OIDC gateway.
CLOUDRON_UID=$(id -u cloudron)
CLOUDRON_GID=$(id -g cloudron)

export NODE_COMPILE_CACHE=/tmp/node-compile-cache
setpriv \
  --reuid="${CLOUDRON_UID}" \
  --regid="${CLOUDRON_GID}" \
  --clear-groups \
  --no-new-privs \
  -- /usr/bin/node /app/code/dist/server/index.js &
GATEWAY_PID=$!

# Supervise both processes: if either exits, tear down cleanly so Cloudron restarts the container.
wait -n "${SPAWNER_PID}" "${GATEWAY_PID}"
EXIT_CODE=$?
kill -TERM "${GATEWAY_PID}" "${SPAWNER_PID}" 2>/dev/null || true
wait || true
exit "${EXIT_CODE}"
