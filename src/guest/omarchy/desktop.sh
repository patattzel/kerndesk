#!/bin/sh
set -eu

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export OMARCHY_PATH=/usr/share/omarchy
export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=Hyprland
export LIBSEAT_BACKEND=seatd SEATD_SOCK=/run/seatd.sock AQ_DRM_DEVICES=/dev/dri/card0
export GDK_BACKEND=wayland ADW_DISABLE_PORTAL=1 GTK_USE_PORTAL=0
export LC_ALL=C.UTF-8
unset DISPLAY WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE

case "${1:-}" in
    --install)
        if ! grep -qx 'upper=data' /run/kw-base; then
            echo "The guest could not mount its writable overlay."
            cat /run/kw-overlay.msg 2>/dev/null || true
            exit 1
        fi
        pacman --config /dev/null -Q omarchy omarchy-settings hyprland quickshell mesa foot
        exit
        ;;
    --probe)
        uname -m
        pacman --config /dev/null -Q hyprland mesa libdrm
        ls /dev/dri
        eglinfo -B -p gbm 2>&1 | grep -E 'GBM platform|EGL vendor string|OpenGL ES profile renderer|eglinfo:' | head -6
        export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display")"
        wayland-info | grep -E 'wl_compositor|wl_output|wl_seat|xdg_wm_base'
        hyprctl -i 0 monitors | sed -n '1,2p'
        hyprctl -i 0 devices | grep -E 'kwinput-(keyboard|mouse|tablet)'
        hyprctl -i 0 layers | grep -E 'namespace: omarchy-(bar|background)' || true
        exit
        ;;
esac

if ! grep -qx 'upper=data' /run/kw-base; then
    echo "The guest could not mount its writable overlay."
    cat /run/kw-overlay.msg 2>/dev/null || true
    exit 1
fi
[ -c /dev/dri/card0 ] || { echo "Guest DRM device is missing"; exit 1; }
[ -d "$XDG_RUNTIME_DIR" ] || sudo install -d -o "$(id -u)" -g "$(id -g)" -m 700 "$XDG_RUNTIME_DIR"

# Reuse seatd and session D-Bus pre-started in init.sh, or start them on demand.
seat=
bus=
if [ ! -S "$SEATD_SOCK" ]; then
    sudo env SEATD_VTBOUND=0 seatd -g video > "$XDG_RUNTIME_DIR/seatd.log" 2>&1 &
    seat=$!
fi
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/kerndesk-bus"
if [ ! -S "$XDG_RUNTIME_DIR/kerndesk-bus" ]; then
    dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" > "$XDG_RUNTIME_DIR/kerndesk-dbus.log" 2>&1 &
    bus=$!
fi

wm=
shell=
terminal=
wallpaper=
ready=
shell_rc=
trap '
    for process in "$terminal" "$shell" "$wallpaper" "$wm" "$bus"; do
        [ -z "$process" ] || kill "$process" 2>/dev/null || true
    done
    [ -z "$ready" ] || rm -f "$ready"
    [ -z "$shell_rc" ] || rm -f "$shell_rc"
    rm -f "$XDG_RUNTIME_DIR/kerndesk-wayland-display"
    [ -z "$seat" ] || sudo kill "$seat" 2>/dev/null || true
' EXIT
trap 'exit 0' INT TERM

for attempt in $(seq 1 80); do
    if [ -S "$SEATD_SOCK" ] && [ -S "$XDG_RUNTIME_DIR/kerndesk-bus" ]; then break; fi
    if [ "$attempt" -eq 80 ]; then
        echo "The virtual seat or D-Bus session did not start"
        cat "$XDG_RUNTIME_DIR/seatd.log" "$XDG_RUNTIME_DIR/kerndesk-dbus.log" 2>/dev/null || true
        exit 1
    fi
    sleep .1
done

if ! sudo udevadm control --timeout=1 --ping 2>/dev/null; then
    sudo /usr/lib/systemd/systemd-udevd --daemon
fi
sudo udevadm trigger --action=add --subsystem-match=input 2>/dev/null || true
sudo udevadm settle --timeout=4 || true
echo "[omarchy] services ready"

omarchy_state="$HOME/.local/state/omarchy"
theme_state="$omarchy_state/current"
if [ ! -e "$theme_state/theme.name" ]; then
    OMARCHY_THEME_HEADLESS=1 omarchy-theme-set tokyo-night >/dev/null 2>&1 || true
fi

config="$XDG_RUNTIME_DIR/kerndesk-session.lua"
if [ "${KERNDESK_HOSTED:-}" = 1 ]; then
    # Software compositing can delay a key release long enough to trigger
    # unwanted repeat in Wayland clients.
    cat > "$config" <<'LUA'
dofile("/usr/local/share/kerndesk/omarchy.lua")
hl.config({
  input = { repeat_rate = 0 },
  animations = { enabled = false },
  decoration = { blur = { enabled = false }, shadow = { enabled = false } },
  misc = { vfr = true },
})
LUA
else
    cat > "$config" <<'LUA'
dofile("/usr/local/share/kerndesk/omarchy.lua")
hl.config({
  animations = { enabled = false },
  decoration = { blur = { enabled = false }, shadow = { enabled = false } },
  misc = { vfr = true },
})
LUA
fi

# Wait for both Wayland and Hyprland's control socket with tight 100ms polling.
start-hyprland -- --config "$config" > "$XDG_RUNTIME_DIR/kerndesk-hyprland.log" 2>&1 &
wm=$!
for attempt in $(seq 1 600); do
    for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
        if [ -S "$socket" ]; then export WAYLAND_DISPLAY="${socket##*/}"; break; fi
    done
    for socket in "$XDG_RUNTIME_DIR"/hypr/*/.socket.sock; do
        if [ -S "$socket" ]; then
            instance_dir=${socket%/*}
            export HYPRLAND_INSTANCE_SIGNATURE="${instance_dir##*/}"
            break
        fi
    done
    if [ -n "${WAYLAND_DISPLAY:-}" ] && [ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then break; fi
    if ! kill -0 "$wm" 2>/dev/null || [ "$attempt" -eq 600 ]; then
        cat "$XDG_RUNTIME_DIR/kerndesk-hyprland.log"
        exit 1
    fi
    sleep .1
done
# Ensure libinput has attached the virtual keyboard before Foot maps so wl_keyboard focus is immediate.
for attempt in $(seq 1 15); do
    if hyprctl -i 0 devices 2>/dev/null | grep -q 'kwinput-keyboard'; then break; fi
    sleep .3
done
printf '%s\n' "$WAYLAND_DISPLAY" > "$XDG_RUNTIME_DIR/kerndesk-wayland-display"
echo "[omarchy] hyprland ready"
dbus-update-activation-environment WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE XDG_CURRENT_DESKTOP XDG_SESSION_TYPE

# Resolve current theme wallpaper (decoding cached PNG from WebP when needed).
background="$(readlink -f "$theme_state/background" 2>/dev/null || true)"
theme_name="$(cat "$theme_state/theme.name" 2>/dev/null || echo tokyo-night)"
if command -v swaybg >/dev/null; then
    render_bg=""
    case "$background" in
        *.png|*.jpg|*.jpeg) render_bg="$background" ;;
        *.webp)
            mkdir -p "$HOME/.cache/kerndesk/wallpapers"
            cached="$HOME/.cache/kerndesk/wallpapers/${theme_name}-$(basename "$background" .webp).png"
            if [ -f "$cached" ]; then
                render_bg="$cached"
            else
                render_bg=/usr/local/share/kerndesk/wallpaper.png
            fi
            ;;
        *) render_bg=/usr/local/share/kerndesk/wallpaper.png ;;
    esac
    if [ -f "$render_bg" ]; then
        nice -n 5 swaybg --image "$render_bg" --mode fill > "$XDG_RUNTIME_DIR/kerndesk-background.log" 2>&1 &
        wallpaper=$!
    fi
fi

ready=$(mktemp)
shell_rc=$(mktemp)
cat > "$shell_rc" <<'BASHRC'
[ ! -r "$HOME/.bashrc" ] || . "$HOME/.bashrc"
__kerndesk_first_prompt() {
    if [[ -n ${KERNDESK_FOOT_READY:-} ]]; then
        printf 'ready\n' > "$KERNDESK_FOOT_READY"
        unset KERNDESK_FOOT_READY
    fi
}
PROMPT_COMMAND=(__kerndesk_first_prompt "${PROMPT_COMMAND[@]}")
BASHRC
KERNDESK_FOOT_READY="$ready" foot --app-id=kerndesk-terminal --font='DejaVu Sans Mono:size=11' bash --rcfile "$shell_rc" -i &
terminal=$!
for attempt in $(seq 1 350); do
    if [ -s "$ready" ]; then break; fi
    if ! kill -0 "$terminal" 2>/dev/null || [ "$attempt" -eq 350 ]; then
        echo "The guest Wayland terminal did not start"
        cat "$XDG_RUNTIME_DIR/kerndesk-hyprland.log"
        exit 1
    fi
    sleep .15
done

# In hosted software-rendering mode, wait for Foot to map and for Hyprland's post-map
# Xwayland/llvmpipe initialization stall to clear so keyboard input works immediately.
if [ "${KERNDESK_HOSTED:-}" = 1 ]; then
    for attempt in $(seq 1 80); do
        if hyprctl -i 0 activewindow 2>/dev/null | grep -q 'kerndesk-terminal'; then
            sleep 1
            if hyprctl -i 0 activewindow 2>/dev/null | grep -q 'kerndesk-terminal'; then
                break
            fi
        fi
        sleep .5
    done
elif [ "${KERNDESK_ENABLE_QUICKSHELL:-0}" = 1 ]; then
    # Quickshell is opt-in until Qt6/QML widget responsiveness on VirtIO-GPU is verified.
    printf '%s\n' "$HYPRLAND_INSTANCE_SIGNATURE" > "$omarchy_state/background-intro.session-id"
    OMARCHY_STARTUP_BACKGROUND="${render_bg:-/usr/local/share/kerndesk/wallpaper.png}" \
        QT_QPA_PLATFORM=wayland QS_DISABLE_FILE_WATCHER=1 QS_NO_RELOAD_POPUP=1 \
        nice -n 2 quickshell -n -p "$OMARCHY_PATH/shell" > "$XDG_RUNTIME_DIR/kerndesk-omarchy-shell.log" 2>&1 &
    shell=$!
fi

# Warm the persistent per-user fontconfig cache once in the background after the desktop is interactive.
fc_marker="$HOME/.cache/kerndesk/fc-warmed"
if [ ! -f "$fc_marker" ] && command -v fc-cache >/dev/null 2>&1; then
    (
        mkdir -p "$HOME/.cache/kerndesk"
        nice -n 10 fc-cache -s /usr/share/fonts/TTF >/dev/null 2>&1 || true
        touch "$fc_marker"
    ) </dev/null >/dev/null 2>&1 &
fi

echo "KernDesk Omarchy display is ready"
wait "$wm"
