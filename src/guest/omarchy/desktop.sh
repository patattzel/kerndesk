#!/bin/sh
set -eu

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export OMARCHY_PATH=/usr/share/omarchy
export XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=Hyprland
export LIBSEAT_BACKEND=seatd SEATD_SOCK=/run/seatd.sock AQ_DRM_DEVICES=/dev/dri/card0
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

[ -c /dev/dri/card0 ] || { echo "Guest DRM device is missing"; exit 1; }
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 700 "$XDG_RUNTIME_DIR"
sudo env SEATD_VTBOUND=0 seatd -g video > "$XDG_RUNTIME_DIR/seatd.log" 2>&1 &
seat=$!
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/kerndesk-bus"
dbus-daemon --session --nofork --address="$DBUS_SESSION_BUS_ADDRESS" > "$XDG_RUNTIME_DIR/kerndesk-dbus.log" 2>&1 &
bus=$!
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
    sudo kill "$seat" 2>/dev/null || true
' EXIT
trap 'exit 0' INT TERM

for attempt in $(seq 1 40); do
    if [ -S "$SEATD_SOCK" ] && [ -S "$XDG_RUNTIME_DIR/kerndesk-bus" ]; then break; fi
    # sudo can already own the launcher while seatd is still opening its socket.
    if [ ! -d "/proc/$seat" ] || ! kill -0 "$bus" 2>/dev/null || [ "$attempt" -eq 40 ]; then
        echo "The virtual seat or D-Bus session did not start"
        cat "$XDG_RUNTIME_DIR/seatd.log" "$XDG_RUNTIME_DIR/kerndesk-dbus.log"
        exit 1
    fi
    sleep .25
done

sudo udevadm control --timeout=2 --ping 2>/dev/null || sudo /usr/lib/systemd/systemd-udevd --daemon
sudo udevadm trigger --action=add --subsystem-match=input
sudo udevadm settle --timeout=5 || true

omarchy_state="$HOME/.local/state/omarchy"
theme_state="$omarchy_state/current"
if [ ! -e "$theme_state/theme.name" ]; then
    OMARCHY_THEME_HEADLESS=1 omarchy-theme-set tokyo-night
fi
if command -v xdg-user-dirs-update >/dev/null; then xdg-user-dirs-update; fi
if [ ! -e "$HOME/.config/xdg-terminals.list" ]; then
    mkdir -p "$HOME/.config"
    printf 'foot.desktop\n' > "$HOME/.config/xdg-terminals.list"
fi
shell_config="$HOME/.config/omarchy/shell.json"
if [ ! -e "$shell_config" ]; then
    mkdir -p "$(dirname "$shell_config")"
    # Locking assumes a local login password. The browser profile uses Cloudron or local access.
    printf '%s\n' '{"version":1,"idle":{"screensaver":0,"lock":0}}' > "$shell_config"
fi

config=/usr/local/share/kerndesk/omarchy.lua
if [ "${KERNDESK_HOSTED:-}" = 1 ]; then
    # Software compositing can delay a key release long enough to trigger
    # unwanted repeat in Wayland clients.
    config="$XDG_RUNTIME_DIR/kerndesk-hosted.lua"
    cat > "$config" <<'LUA'
dofile("/usr/local/share/kerndesk/omarchy.lua")
hl.config({
  input = { repeat_rate = 0 },
  animations = { enabled = false },
  decoration = { blur = { enabled = false } },
})
LUA
fi

# Wait for both Wayland and Hyprland's control socket before launching clients.
start-hyprland -- --config "$config" > "$XDG_RUNTIME_DIR/kerndesk-hyprland.log" 2>&1 &
wm=$!
for attempt in $(seq 1 100); do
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
    if ! kill -0 "$wm" 2>/dev/null || [ "$attempt" -eq 100 ]; then
        cat "$XDG_RUNTIME_DIR/kerndesk-hyprland.log"
        exit 1
    fi
    sleep .5
done
printf '%s\n' "$WAYLAND_DISPLAY" > "$XDG_RUNTIME_DIR/kerndesk-wayland-display"
dbus-update-activation-environment WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE XDG_CURRENT_DESKTOP XDG_SESSION_TYPE

background="$(readlink -f "$theme_state/background" || true)"
if command -v swaybg >/dev/null; then
    case "$background" in
        *.png|*.jpg|*.jpeg) ;;
        *) background=/usr/local/share/kerndesk/wallpaper.png ;;
    esac
    if [ -f "$background" ]; then
        nice -n 5 swaybg --image "$background" --mode fill > "$XDG_RUNTIME_DIR/kerndesk-background.log" 2>&1 &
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
for attempt in $(seq 1 60); do
    if [ -s "$ready" ]; then break; fi
    if ! kill -0 "$terminal" 2>/dev/null || [ "$attempt" -eq 60 ]; then
        echo "The guest Wayland terminal did not start"
        cat "$XDG_RUNTIME_DIR/kerndesk-hyprland.log"
        exit 1
    fi
    sleep .5
done

# Quickshell's experimental browser path competes with input on llvmpipe.
if [ "${KERNDESK_HOSTED:-}" != 1 ]; then
    # Skip the physical boot splash handoff and give the desktop priority.
    printf '%s\n' "$HYPRLAND_INSTANCE_SIGNATURE" > "$omarchy_state/background-intro.session-id"
    OMARCHY_STARTUP_BACKGROUND="$background" \
        QT_QPA_PLATFORM=wayland QS_DISABLE_FILE_WATCHER=1 QS_NO_RELOAD_POPUP=1 \
        nice -n 10 quickshell -n -p "$OMARCHY_PATH/shell" > "$XDG_RUNTIME_DIR/kerndesk-omarchy-shell.log" 2>&1 &
    shell=$!
fi
echo "KernDesk Omarchy display is ready"
wait "$wm"
