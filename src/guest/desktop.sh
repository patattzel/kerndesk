#!/bin/sh
set -eu

# Route package requests via the browser's same-origin package endpoint.
# Keep the upstream sources unchanged.
install_packages() {
    if command -v Xorg >/dev/null &&
        command -v openbox >/dev/null &&
        command -v xterm >/dev/null &&
        command -v eglinfo >/dev/null; then
        return
    fi
    if ! test -f /etc/apt/kerndesk.list; then
        printf '%s\n' 'deb http://packages.kerndesk.test trixie main' |
            sudo tee /etc/apt/kerndesk.list >/dev/null
    fi
    apt_flags='-o Dir::Etc::sourcelist=/etc/apt/kerndesk.list -o Dir::Etc::sourceparts=- -o Acquire::Retries=1'
    echo "Downloading Debian desktop packages…"
    # shellcheck disable=SC2086
    sudo apt-get $apt_flags update
    # shellcheck disable=SC2086
    sudo env DEBIAN_FRONTEND=noninteractive apt-get $apt_flags install -y --no-install-recommends \
        xserver-xorg-core xserver-xorg-input-evdev x11-xserver-utils libgl1-mesa-dri \
        libglx-mesa0 libegl-mesa0 libgles2 mesa-utils openbox xterm fonts-dejavu-core
    sync
}

if [ "${1:-}" = "--install" ]; then
    install_packages
    exit
fi

[ -c /dev/dri/card0 ] || { echo "Guest DRM device is missing"; exit 1; }

export DISPLAY=:0 XDG_SESSION_TYPE=x11
unset WAYLAND_DISPLAY
sudo Xorg "$DISPLAY" -config kw-kms.conf -nolisten tcp -noreset > /tmp/kerndesk-xorg.log 2>&1 &
xorg=$!
trap 'sudo kill "$xorg" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM
for attempt in $(seq 1 120); do
    if xset q >/dev/null 2>&1; then break; fi
    if ! kill -0 "$xorg" 2>/dev/null || [ "$attempt" -eq 120 ]; then
        cat /tmp/kerndesk-xorg.log
        exit 1
    fi
    sleep 0.5
done

xsetroot -solid '#19333a'
xterm -title 'KernDesk Debian' -bg '#111f24' -fg '#e5f4ed' -fa 'DejaVu Sans Mono' -fs 11 \
    -geometry 75x22+48+48 &
echo "KernDesk Xorg display is ready"
openbox
