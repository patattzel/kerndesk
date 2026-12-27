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
export XDG_DATA_DIRS="/usr/local/share:/usr/share"
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/lsiopy/bin:/usr/bin:/bin"
export OMARCHY_PATH="/usr/share/omarchy"
export PULSE_RUNTIME_PATH="${XDG_RUNTIME_DIR}/pulse"
export PULSE_SERVER="unix:${PULSE_RUNTIME_PATH}/native"

# Never inherit an X11 DISPLAY from the container image so wlroots/labwc always
# chooses the nested Wayland backend on pixelflux's wayland-1 socket.
unset DISPLAY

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

# Configure Selkies 2.3.2 in pure headless Wayland mode (pixelflux Smithay compositor -> wayland-1).
export SELKIES_WAYLAND_SOCKET_INDEX=1
export SELKIES_WAYLAND=true
export SELKIES_SUBFOLDER="${SELKIES_SUBFOLDER:-/desktop/}"
export SELKIES_UNIX_SOCKET="${SELKIES_UNIX_SOCKET:?SELKIES_UNIX_SOCKET must be set}"
export SELKIES_ENABLE_BASIC_AUTH=false
export SELKIES_ALLOWED_ORIGINS="*"
export SELKIES_MODE=websockets
export SELKIES_ENABLE_DUAL_MODE=false
export SELKIES_USE_BROWSER_CURSORS=true
export SELKIES_ENABLE_RESIZE=true
# A nonzero manual width or height locks the stream, even with resize enabled.
# Use CSS pixels by default on high-density laptops. HiDPI remains selectable.
export SELKIES_USE_CSS_SCALING=true
export SELKIES_MAC_OPTION_AS_ALT=true
export SELKIES_MAC_CMD_AS_CTRL=true
export SELKIES_ENABLE_CLIPBOARD=true
export SELKIES_AUDIO_ENABLED=true
export SELKIES_MICROPHONE_ENABLED=false
export SELKIES_GAMEPAD_ENABLED="false|locked"
export SELKIES_ENABLE_SHARING=false
export SELKIES_UI_SIDEBAR_SHOW_SHARING=false
export SELKIES_UI_SIDEBAR_SHOW_GAMING_MODE=false
export SELKIES_UI_SIDEBAR_SHOW_FULLSCREEN=false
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
export SELKIES_FILE_MANAGER_PATH="${HOME}"
export FILE_MANAGER_PATH="${HOME}"

# Create the Selkies Unix socket with group rw (0660) inside the setgid-cloudron directory
# so ONLY this user and the cloudron gateway can connect to it.
(
  umask 0007
  exec /opt/kerndesk-selkies/bin/selkies \
    --unix-socket="${SELKIES_UNIX_SOCKET}" \
    --enable-basic-auth=false \
    --subfolder="${SELKIES_SUBFOLDER}"
) &
SELKIES_PID=$!

cleanup() {
  for pid in "${PROBE_PID:-}" "${DE_PID:-}" "${SELKIES_PID:-}" "${PA_PID:-}" "${DBUS_PID:-}"; do
    if [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  rm -f "${SELKIES_UNIX_SOCKET}" "${XDG_RUNTIME_DIR}/app-wayland-display"
  if [ -n "${KERNDESK_READY_FILE:-}" ]; then rm -f "$KERNDESK_READY_FILE"; fi
}
trap cleanup EXIT
trap 'exit 0' TERM INT

# Wait until pixelflux's headless Wayland compositor socket (wayland-1) is actually
# accepting client connections (not just bound on disk).
WAYLAND_PARENT="wayland-1"
WAYLAND_SOCK="${XDG_RUNTIME_DIR}/${WAYLAND_PARENT}"
WAYLAND_READY=0
for _ in $(seq 1 100); do
  if [ -S "${WAYLAND_SOCK}" ] && /lsiopy/bin/python -c "import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(0.2); s.connect(sys.argv[1]); s.close()" "${WAYLAND_SOCK}" 2>/dev/null; then
    WAYLAND_READY=1
    break
  fi
  if ! kill -0 "${SELKIES_PID}" 2>/dev/null; then
    echo "[kerndesk-session] Selkies exited before wayland-1 became ready." >&2
    exit 1
  fi
  sleep 0.15
done

if [ "${WAYLAND_READY}" != "1" ]; then
  echo "[kerndesk-session] Timed out waiting for ${WAYLAND_SOCK} to accept connections." >&2
  exit 1
fi

# Migrate KernDesk-managed desktop configs for existing Cloudron users on container upgrades,
# without touching personal files, browser profiles, or dotfiles.
KERNDESK_SKEL_VERSION=3
SKEL_VER_FILE="${HOME}/.kerndesk-skel-version"
CURRENT_SKEL_VER=$(cat "${SKEL_VER_FILE}" 2>/dev/null || echo "0")
if [ "${CURRENT_SKEL_VER}" -lt "${KERNDESK_SKEL_VERSION}" ] 2>/dev/null && [ -d /usr/share/kerndesk/skel/.config ]; then
  for rel in \
    waybar \
    xdg-desktop-portal \
    gtk-3.0 \
    gtk-4.0 \
    xdg-terminals.list \
    mimeapps.list \
    foot/foot.ini \
    foot/theme.ini \
    fuzzel/fuzzel.ini \
    labwc/rc.xml \
    labwc/menu.xml; do
    src="/usr/share/kerndesk/skel/.config/${rel}"
    dst="${HOME}/.config/${rel}"
    if [ -d "${src}" ]; then
      mkdir -p "${dst}"
      cp -af "${src}/." "${dst}/"
    elif [ -f "${src}" ]; then
      mkdir -p "$(dirname "${dst}")"
      cp -af "${src}" "${dst}"
    fi
  done
  printf '%s\n' "${KERNDESK_SKEL_VERSION}" > "${SKEL_VER_FILE}"
fi

# Only replace pristine defaults from earlier versions. Keep edited files, deletions and custom themes.
skel_version=$(cat "${SKEL_VER_FILE}" 2>/dev/null || true)
if [[ "$skel_version" =~ ^[345]$ ]]; then
  update_default() {
    local path="${HOME}/.config/$1" tmp
    if [ -f "$path" ] && [ ! -L "$path" ] && [ "$(sha256sum < "$path" | cut -d' ' -f1)" = "$2" ]; then
      tmp=$(mktemp "$path.XXXXXX")
      cp "/usr/share/kerndesk/skel/.config/$1" "$tmp"
      mv -f "$tmp" "$path"
    fi
  }
  if [ "$skel_version" != 5 ]; then
    update_default waybar/dock.jsonc 2ec358514b651c010bb33358cb02020133026b7b6838daea2c098c0c8d31240d
    update_default waybar/dock.css c70609384cfc02d757f926a7be4027db2eb2df643545287d28ef5c31cf0baad9
    update_default labwc/menu.xml d314f80d87b53790e75e28dc3e8c6edb8ac4e358256f0ccbe26c26251a952552
    update_default labwc/rc.xml 2db727c16feb94664ab44159ed566c3eef7e03eabf64c87329bb91db4a351f06
    update_default waybar/config.jsonc 07216d757316b95146639c2f8daa3a5ff3d70c2f0f3c7abfcc5642274050f7d3
    # The v0.3.1 dock and top bar need stylesheet watching as well.
    update_default waybar/config.jsonc 0801640a5efa42c0a2f750dcfea2f5819a74331baa6a521c7c868095a3036d60
    update_default waybar/dock.jsonc 067d59ca0f5df18f1cb2247cbfc0e73f37c1a2073c310842e5ab9ee6aaadb7d9
  fi
  # btop needs at least 80x24 cells even on high-DPI desktops.
  update_default foot/foot.ini a35f41ead5a1a7ec3eea656addbbd81338db7afce3287aa493d7a7536ce9acdd
  printf '6\n' > "${SKEL_VER_FILE}"
fi

# Default Bash prompt: keep internal account and container names out of
# both the prompt and the Foot title. Do not modify user shells or symlinks.
if [ -f "$HOME/.bashrc" ] && [ ! -L "$HOME/.bashrc" ] &&
  cmp -s "$HOME/.bashrc" /etc/skel/.bashrc; then
  cat >> "$HOME/.bashrc" <<'PROMPT'

# KernDesk: show the current directory and a green arrow.
PS1='\[\e]0;Terminal\a\e[1;36m\]\W\[\e[0;32m\] \342\235\257\[\e[0m\] '
PROMPT
fi

# Per-user desktop entries take precedence over system NoDisplay entries.
# Archive only unmodified upstream shortcuts once, leaving custom launchers alone.
if [ ! -e "${HOME}/.kerndesk-launchers-v1" ]; then
  archive="${XDG_DATA_HOME}/kerndesk/stock-launchers"
  mkdir -p "$archive"
  for name in 'Activity Monitor' Amap Basecamp Bilibili ChatGPT DeepSeek Discord \
    'Game Vibes' 'Google Contacts' 'Google Maps' 'Google Messages' 'Google Photos' \
    HEY Herdr Netflix Qwen Spotify Weibo WhatsApp X YouTube Zoom \
    omarchy-agent omarchy-browser omarchy-launch-editor omarchy-terminal; do
    entry="${XDG_DATA_HOME}/applications/$name.desktop"
    if [ -f "$entry" ] && [ ! -L "$entry" ] && \
      cmp -s "$entry" "/etc/skel/.local/share/applications/$name.desktop"; then
      mv -n "$entry" "$archive/"
    fi
  done
  touch "${HOME}/.kerndesk-launchers-v1"
fi

# Older Omarchy profiles lack the new titlebar icon in this stock shortcut.
# Compare the entire file with that one metadata line removed. Never move a
# customised or restored launcher, even if it runs the same command.
if [ ! -e "${HOME}/.kerndesk-launchers-v2" ]; then
  entry="${XDG_DATA_HOME}/applications/Activity Monitor.desktop"
  template="/etc/skel/.local/share/applications/Activity Monitor.desktop"
  archive="${XDG_DATA_HOME}/kerndesk/stock-launchers"
  if [ -f "$entry" ] && [ ! -L "$entry" ] && [ -f "$template" ] && \
    [ ! -e "$archive/Activity Monitor.desktop" ] && \
    grep -qxF 'X-Omarchy-Titlebar-Icon=btop-logo' "$template" && \
    sed '/^X-Omarchy-Titlebar-Icon=btop-logo$/d' "$template" | cmp -s "$entry" -; then
    mkdir -p "$archive"
    mv -n "$entry" "$archive/"
  fi
  touch "${HOME}/.kerndesk-launchers-v2"
fi

# Apply the user's selected Omarchy 4.6 theme before starting the compositor.
THEME="${KERNDESK_THEME:-tokyo-night}"
if [ -x /usr/local/bin/kerndesk-apply-theme.sh ]; then
  /usr/local/bin/kerndesk-apply-theme.sh "${THEME}" --no-reload >/dev/null 2>&1 || true
fi

# Default `auto` to labwc (Omarchy 4.6 Studio: nested Wayland + pixman 60 FPS) so it
# never touches DRM/libseat/video groups on any Cloudron VPS. Users can explicitly
# select `hyprland` from the KernDesk top bar.
COMPOSITOR="${KERNDESK_COMPOSITOR:-auto}"
if [ "${COMPOSITOR}" = "auto" ]; then
  COMPOSITOR="labwc"
fi

export XCURSOR_THEME="Adwaita"
export XCURSOR_SIZE=28
export GTK_USE_PORTAL=1
export XKB_DEFAULT_RULES=evdev
export XKB_DEFAULT_LAYOUT="${XKB_DEFAULT_LAYOUT:-us}"
export QT_QPA_PLATFORM="wayland;xcb"
export GDK_BACKEND="wayland,x11"
export SDL_VIDEODRIVER="wayland,x11"
export MOZ_ENABLE_WAYLAND=1
export ELECTRON_OZONE_PLATFORM_HINT=auto
export XDG_SESSION_TYPE=wayland

# Probe as the desktop user. The streaming socket can accept clients before
# Wayland is ready. Do not resize the display during compositor setup.
record_inner_wayland_display() {
  local candidate base
  for _ in $(seq 1 120); do
    kill -0 "$DE_PID" 2>/dev/null || return 0
    for candidate in "$XDG_RUNTIME_DIR"/wayland-*; do
      [ -S "$candidate" ] || continue
      base=${candidate##*/}
      [[ "$base" =~ ^wayland-[0-9]+$ && "$base" != "$WAYLAND_PARENT" ]] || continue
      if WAYLAND_DISPLAY="$base" timeout 1 wlrctl toplevel list >/dev/null 2>&1; then
        sleep .35
        kill -0 "$DE_PID" 2>/dev/null || return 0
        [ -S "$candidate" ] || continue
        printf '%s\n' "$base" > "$XDG_RUNTIME_DIR/app-wayland-display"
        if [ -n "${KERNDESK_READY_FILE:-}" ]; then touch "$KERNDESK_READY_FILE"; fi
        return 0
      fi
    done
    sleep .1
  done
}

wait_for_compositor() {
  local status=0
  record_inner_wayland_display &
  PROBE_PID=$!
  wait "$DE_PID" || status=$?
  DE_PID=
  kill "$PROBE_PID" 2>/dev/null || true
  wait "$PROBE_PID" 2>/dev/null || true
  PROBE_PID=
  return "$status"
}

launch_labwc() {
  rm -f "${XDG_RUNTIME_DIR}/app-wayland-display"
  echo "labwc" > "${XDG_RUNTIME_DIR}/active-compositor"
  unset DISPLAY
  export XDG_CURRENT_DESKTOP="labwc:wlroots"
  export WAYLAND_DISPLAY="${WAYLAND_PARENT}"
  # Force nested Wayland backend + software pixman renderer so labwc NEVER attempts
  # DRM/libseat/input/video group access inside an unprivileged Cloudron container.
  export WLR_BACKENDS=wayland
  export WLR_RENDERER=pixman
  export WLR_RENDERER_ALLOW_SOFTWARE=1
  export WLR_NO_HARDWARE_CURSORS=1
  export LIBGL_ALWAYS_SOFTWARE=1

  local attempt status started
  for attempt in 1 2; do
    started=$SECONDS
    status=0
    labwc -s /usr/local/bin/kerndesk-labwc-autostart.sh &
    DE_PID=$!
    wait_for_compositor || status=$?
    # One bounded recovery for the early SIGBUS observed at first resize.
    # Never loop on a broken desktop or restart an established session.
    if ((status != 135 || attempt != 1 || SECONDS - started >= 15)); then
      return "$status"
    fi
    kill -0 "$SELKIES_PID" 2>/dev/null || return "$status"
    echo "[kerndesk-session] Early Studio SIGBUS, retrying the compositor once." >&2
    df -k /dev/shm >&2 || true
    rm -f "$XDG_RUNTIME_DIR/app-wayland-display"
    if [ -n "${KERNDESK_READY_FILE:-}" ]; then rm -f "$KERNDESK_READY_FILE"; fi
    sleep 1
  done
}

launch_hyprland() {
  rm -f "${XDG_RUNTIME_DIR}/app-wayland-display"
  echo "hyprland" > "${XDG_RUNTIME_DIR}/active-compositor"
  unset DISPLAY
  export XDG_CURRENT_DESKTOP="Hyprland"
  export WAYLAND_DISPLAY="${WAYLAND_PARENT}"
  export AQ_BACKENDS=wayland
  export WLR_BACKENDS=wayland
  export WLR_RENDERER_ALLOW_SOFTWARE=1
  export WLR_NO_HARDWARE_CURSORS=1
  export LIBGL_ALWAYS_SOFTWARE=1
  export GALLIUM_DRIVER=llvmpipe

  START_TS=$(date +%s)
  Hyprland &
  DE_PID=$!
  wait_for_compositor || true
  END_TS=$(date +%s)

  # If nested Hyprland exited quickly (e.g. unsupported software GL), automatically fall back to labwc.
  if [ $((END_TS - START_TS)) -lt 6 ] && kill -0 "${SELKIES_PID}" 2>/dev/null; then
    echo "[kerndesk-session] Hyprland exited early in nested mode; falling back to Omarchy 4.6 Studio (labwc)." >&2
    if [ -n "${KERNDESK_READY_FILE:-}" ]; then rm -f "$KERNDESK_READY_FILE"; fi
    # Allow the parent display to reclaim the old compositor's buffers.
    sleep .5
    launch_labwc
  fi
}

if [ "${COMPOSITOR}" = "hyprland" ] && command -v Hyprland >/dev/null 2>&1; then
  launch_hyprland
else
  launch_labwc
fi
