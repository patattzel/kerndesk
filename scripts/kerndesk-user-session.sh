#!/usr/bin/env bash
set -euo pipefail

# Runs completely unprivileged as omaboxNNN (UID 2000+, --no-new-privs, no sudo).
umask 0077

export HOME="${HOME:?HOME must be set}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR must be set}"
export TMPDIR="${TMPDIR:-${XDG_RUNTIME_DIR}/tmp}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${HOME}/.config}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-${HOME}/.local/share}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-${HOME}/.cache}"
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/lsiopy/bin:/usr/bin:/bin"
export OMARCHY_PATH="/usr/share/omarchy"
export PULSE_RUNTIME_PATH="${XDG_RUNTIME_DIR}/pulse"
export PULSE_SERVER="unix:${PULSE_RUNTIME_PATH}/native"

mkdir -p "${XDG_RUNTIME_DIR}" "${TMPDIR}" "${PULSE_RUNTIME_PATH}" \
  "${XDG_CONFIG_HOME}" "${XDG_DATA_HOME}" "${XDG_CACHE_HOME}"

# Start a private session D-Bus for this user.
DBUS_ADDR="unix:path=${XDG_RUNTIME_DIR}/bus"
dbus-daemon --session --address="${DBUS_ADDR}" --nofork --nopidfile >/dev/null 2>&1 &
DBUS_PID=$!
export DBUS_SESSION_BUS_ADDRESS="${DBUS_ADDR}"

# Start a private PulseAudio server with virtual null sinks for Selkies Opus audio.
if command -v pulseaudio >/dev/null 2>&1; then
  pulseaudio \
    --daemonize=no \
    --exit-idle-time=-1 \
    --disallow-exit \
    --log-level=0 \
    --log-target=stderr >/dev/null 2>&1 &
  PA_PID=$!
  for _ in $(seq 1 20); do
    if pactl info >/dev/null 2>&1; then
      pactl load-module module-null-sink sink_name=output sink_properties=device.description=output >/dev/null 2>&1 || true
      pactl load-module module-null-sink sink_name=input sink_properties=device.description=input >/dev/null 2>&1 || true
      break
    fi
    sleep 0.2
  done
else
  PA_PID=""
fi

# Configure Selkies 2.2 in pure headless Wayland mode (pixelflux Smithay compositor -> wayland-1).
export PIXELFLUX_WAYLAND=true
export SELKIES_WAYLAND=true
export SELKIES_SUBFOLDER="${SELKIES_SUBFOLDER:-/desktop/}"
export SELKIES_UNIX_SOCKET="${SELKIES_UNIX_SOCKET:?SELKIES_UNIX_SOCKET must be set}"
export SELKIES_ENABLE_BASIC_AUTH=false
export SELKIES_ALLOWED_ORIGINS="*"
export SELKIES_MODE=websockets
export SELKIES_ENABLE_DUAL_MODE=false
export SELKIES_USE_BROWSER_CURSORS=true
export SELKIES_ENABLE_RESIZE=true
export SELKIES_ENABLE_CLIPBOARD=true
export SELKIES_AUDIO_ENABLED=true
export SELKIES_MICROPHONE_ENABLED=false
export SELKIES_GAMEPAD_ENABLED=false
export SELKIES_WEBCAM_ENABLED=false
export SELKIES_ENCODER="h264enc,vp8enc,vp9enc,jpeg"
export SELKIES_FRAMERATE="${KERNDESK_FRAMERATE:-60}"
export SELKIES_VIDEO_CRF="${KERNDESK_VIDEO_CRF:-22}"
export SELKIES_VIDEO_PAINTOVER_CRF=12
export SELKIES_UI_TITLE="KernDesk · Omarchy 4.6"
export SELKIES_UI_SHOW_CORE_BUTTONS=true
export SELKIES_UI_SIDEBAR_SHOW_GAMEPADS="false|locked"
export SELKIES_UI_SIDEBAR_SHOW_WEBCAM="false|locked"
export SELKIES_UI_SIDEBAR_SHOW_APPS="false|locked"
export SELKIES_UI_SIDEBAR_SHOW_FILES="true"
export FILE_MANAGER_PATH="${HOME}"

# Create the Selkies Unix socket with group rw (0660) inside the setgid-cloudron directory
# so ONLY this user and the cloudron gateway can connect to it.
(
  umask 0007
  exec /lsiopy/bin/selkies \
    --unix-socket="${SELKIES_UNIX_SOCKET}" \
    --enable-basic-auth=false \
    --subfolder="${SELKIES_SUBFOLDER}"
) &
SELKIES_PID=$!

cleanup() {
  for pid in "${DE_PID:-}" "${BAR_PID:-}" "${BG_PID:-}" "${MAKO_PID:-}" "${SELKIES_PID:-}" "${PA_PID:-}" "${DBUS_PID:-}"; do
    if [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  rm -f "${SELKIES_UNIX_SOCKET}"
}
trap cleanup TERM INT EXIT

# Wait for pixelflux's headless Wayland compositor socket (wayland-1) to appear.
WAYLAND_PARENT="wayland-1"
for _ in $(seq 1 100); do
  if [ -S "${XDG_RUNTIME_DIR}/${WAYLAND_PARENT}" ]; then
    break
  fi
  if ! kill -0 "${SELKIES_PID}" 2>/dev/null; then
    echo "[kerndesk-session] Selkies exited before wayland-1 became ready." >&2
    exit 1
  fi
  sleep 0.15
done

if [ ! -S "${XDG_RUNTIME_DIR}/${WAYLAND_PARENT}" ]; then
  echo "[kerndesk-session] Timed out waiting for ${XDG_RUNTIME_DIR}/${WAYLAND_PARENT}" >&2
  exit 1
fi

# Apply the user's selected Omarchy 4.6 theme before starting the compositor.
THEME="${KERNDESK_THEME:-tokyo-night}"
if [ -x /usr/local/bin/kerndesk-apply-theme.sh ]; then
  /usr/local/bin/kerndesk-apply-theme.sh "${THEME}" --no-reload >/dev/null 2>&1 || true
fi

# Determine whether a hardware GPU render node is available.
HAS_GPU=0
for node in /dev/dri/renderD*; do
  if [ -c "${node}" ] && [ -r "${node}" ] && [ -w "${node}" ]; then
    HAS_GPU=1
    break
  fi
done

COMPOSITOR="${KERNDESK_COMPOSITOR:-auto}"
if [ "${COMPOSITOR}" = "auto" ]; then
  if [ "${HAS_GPU}" = "1" ]; then
    COMPOSITOR="hyprland"
  else
    COMPOSITOR="labwc"
  fi
fi

export XCURSOR_THEME="Adwaita"
export XCURSOR_SIZE=24
export XKB_DEFAULT_RULES=evdev
export XKB_DEFAULT_LAYOUT="${XKB_DEFAULT_LAYOUT:-us}"
export QT_QPA_PLATFORM="wayland;xcb"
export GDK_BACKEND="wayland,x11"
export SDL_VIDEODRIVER="wayland,x11"
export MOZ_ENABLE_WAYLAND=1
export ELECTRON_OZONE_PLATFORM_HINT=auto
export XDG_SESSION_TYPE=wayland

launch_labwc() {
  echo "labwc" > "${XDG_RUNTIME_DIR}/active-compositor"
  export XDG_CURRENT_DESKTOP="labwc:wlroots"
  export WAYLAND_DISPLAY="${WAYLAND_PARENT}"
  if [ "${HAS_GPU}" = "0" ]; then
    export WLR_RENDERER=pixman
    export WLR_RENDERER_ALLOW_SOFTWARE=1
  fi

  labwc -s /usr/local/bin/kerndesk-labwc-autostart.sh &
  DE_PID=$!
  wait "${DE_PID}"
}

launch_hyprland() {
  echo "hyprland" > "${XDG_RUNTIME_DIR}/active-compositor"
  export XDG_CURRENT_DESKTOP="Hyprland"
  export WAYLAND_DISPLAY="${WAYLAND_PARENT}"
  export AQ_BACKENDS=wayland
  if [ "${HAS_GPU}" = "0" ]; then
    export WLR_RENDERER_ALLOW_SOFTWARE=1
    export LIBGL_ALWAYS_SOFTWARE=1
    export GALLIUM_DRIVER=llvmpipe
  fi

  START_TS=$(date +%s)
  Hyprland &
  DE_PID=$!
  wait "${DE_PID}" || true
  END_TS=$(date +%s)

  # If nested Hyprland exited quickly (e.g. unsupported software GL), automatically fall back to labwc.
  if [ $((END_TS - START_TS)) -lt 6 ] && kill -0 "${SELKIES_PID}" 2>/dev/null; then
    echo "[kerndesk-session] Hyprland exited early in nested mode; falling back to Omarchy 4.6 Studio (labwc)." >&2
    launch_labwc
  fi
}

if [ "${COMPOSITOR}" = "hyprland" ] && command -v Hyprland >/dev/null 2>&1; then
  launch_hyprland
else
  launch_labwc
fi
