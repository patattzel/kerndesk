#!/bin/sh
set -eu

install_packages() {
    if [ -n "$(dpkg --audit)" ]; then
        sudo env DEBIAN_FRONTEND=noninteractive dpkg --configure -a
    fi
    if command -v Hyprland >/dev/null && command -v foot >/dev/null &&
        command -v wayland-info >/dev/null && command -v seatd >/dev/null &&
        command -v eglinfo >/dev/null; then
        return
    fi
    if [ ! -f /etc/apt/kerndesk-hyprland.list ]; then
        printf '%s\n' 'deb http://packages.kerndesk.test trixie main' \
            'deb http://packages.kerndesk.test trixie-backports main' |
            sudo tee /etc/apt/kerndesk-hyprland.list >/dev/null
    fi
    # Disable HTTP pipelining for index downloads through the browser Fetch bridge and keep apt caches in tmpfs.
    apt_tmp=$(mktemp -d /tmp/kerndesk-apt.XXXXXX)
    mkdir -p "$apt_tmp/lists/partial" "$apt_tmp/archives/partial"
    chmod 755 "$apt_tmp" "$apt_tmp/lists" "$apt_tmp/archives"
    chmod 1777 "$apt_tmp/lists/partial" "$apt_tmp/archives/partial"
    apt_flags="-o Dir::Etc::sourcelist=/etc/apt/kerndesk-hyprland.list -o Dir::Etc::sourceparts=- -o Acquire::Retries=1 -o Acquire::http::Pipeline-Depth=0 -o Acquire::http::Timeout=30 -o Dir::State::lists=$apt_tmp/lists -o Dir::Cache::archives=$apt_tmp/archives -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= -o APT::Keep-Downloaded-Packages=false -o Dpkg::Options::=--force-unsafe-io -o Dpkg::Options::=--path-exclude=/usr/share/doc/* -o Dpkg::Options::=--path-exclude=/usr/share/man/* -o Dpkg::Options::=--path-exclude=/usr/share/locale/*"
    echo "Downloading Debian Hyprland packages…"
    # shellcheck disable=SC2086
    sudo apt-get $apt_flags update
    # Hyprland needs the newer libxkbcommon from the same suite.
    # shellcheck disable=SC2086
    sudo env DEBIAN_FRONTEND=noninteractive apt-get $apt_flags install -t trixie-backports -y --no-install-recommends \
        hyprland foot wayland-utils seatd udev mesa-utils fonts-dejavu-core
    sudo rm -rf "$apt_tmp"
    sync
}

if [ "${1:-}" = "--install" ]; then
    install_packages
    exit
fi

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
if [ "${1:-}" = "--probe" ]; then
    uname -m
    ls /dev/dri
    eglinfo -B -p gbm 2>&1 | grep -E 'GBM platform|EGL vendor string|OpenGL ES profile renderer|eglinfo:' | head -6
    export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display")"
    wayland-info | grep -E 'wl_compositor|wl_output|wl_seat|xdg_wm_base'
    hyprctl -i 0 monitors | sed -n '1,2p'
    hyprctl -i 0 devices | grep -E "kwinput-(keyboard|mouse|tablet)"
    exit
fi

[ -c /dev/dri/card0 ] || { echo "Guest DRM device is missing"; exit 1; }

export LIBSEAT_BACKEND=seatd SEATD_SOCK=/run/seatd.sock AQ_DRM_DEVICES=/dev/dri/card0
export XDG_SESSION_TYPE=wayland LC_ALL=C.UTF-8
unset DISPLAY WAYLAND_DISPLAY
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 700 "$XDG_RUNTIME_DIR"
# The guest's SysV init can start seatd with a VT-bound seat. This kernel
# omits virtual terminals, so acquire DRM and input from a VT-less seat.
sudo service seatd stop >/dev/null 2>&1 || true
sudo env SEATD_VTBOUND=0 seatd -g video > "$XDG_RUNTIME_DIR/seatd.log" 2>&1 &
seat=$!
wm=
terminal=
ready=
shell_rc=
trap '
    for process in "$terminal" "$wm"; do
        [ -z "$process" ] || kill "$process" 2>/dev/null || true
    done
    [ -z "$ready" ] || rm -f "$ready"
    [ -z "$shell_rc" ] || rm -f "$shell_rc"
    rm -f "$XDG_RUNTIME_DIR/kerndesk-wayland-display"
    sudo kill "$seat" 2>/dev/null || true
' EXIT
trap 'exit 0' INT TERM

for attempt in $(seq 1 40); do
    if [ -S "$SEATD_SOCK" ]; then break; fi
    if ! kill -0 "$seat" 2>/dev/null || [ "$attempt" -eq 40 ]; then
        cat "$XDG_RUNTIME_DIR/seatd.log"
        exit 1
    fi
    sleep .25
done

# Populate the udev database for libinput's seat discovery.
sudo udevadm control --timeout=2 --ping 2>/dev/null || sudo /usr/lib/systemd/systemd-udevd --daemon
sudo udevadm trigger --action=add --subsystem-match=input
sudo udevadm settle --timeout=5 || true

config="$HOME/.config/hypr/hyprland.conf"
if [ ! -f "$config" ]; then
    mkdir -p "$(dirname "$config")"
    cat > "$config" <<'CONFIG'
monitor = , preferred, auto, 1
cursor:no_hardware_cursors = true
misc:disable_hyprland_logo = true
misc:disable_splash_rendering = true
bind = SUPER, Return, exec, foot
CONFIG
fi

Hyprland --config "$config" > "$XDG_RUNTIME_DIR/kerndesk-hyprland.log" 2>&1 &
wm=$!
for attempt in $(seq 1 100); do
    for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
        if [ -S "$socket" ]; then
            export WAYLAND_DISPLAY="${socket##*/}"
            break 2
        fi
    done
    if ! kill -0 "$wm" 2>/dev/null || [ "$attempt" -eq 100 ]; then
        cat "$XDG_RUNTIME_DIR/kerndesk-hyprland.log"
        exit 1
    fi
    sleep .5
done

printf '%s\n' "$WAYLAND_DISPLAY" > "$XDG_RUNTIME_DIR/kerndesk-wayland-display"
ready=$(mktemp)
shell_rc=$(mktemp)
# The Foot child can start before Bash is ready to accept keyboard input.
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
KERNDESK_FOOT_READY="$ready" foot --font='DejaVu Sans Mono:size=11' bash --rcfile "$shell_rc" -i &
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
echo "KernDesk Hyprland display is ready"
wait "$wm"
