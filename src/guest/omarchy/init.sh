#!/bin/bash
set -u
export PATH=/usr/local/sbin:/usr/local/bin:/usr/bin
export HOME=/root
cd /root

action=
trap 'action=poweroff' USR1
trap 'action=reboot' USR2
/usr/lib/kw/rc
/usr/lib/kw/net background
systemd-machine-id-setup
dbus-uuidgen --ensure
mkdir -p /run/dbus
dbus-daemon --system --fork
/usr/lib/kw/welcome

console() {
    while :; do
        setsid -c /usr/bin/kwbox tty login <>/dev/hvc0 >&0 2>&0
        sleep 1
    done
}
commands() {
    /usr/lib/kw/net wait 2>/dev/null || true
    while :; do
        /usr/bin/kwbox tty serve
        sleep 1
    done
}
console &
commands </dev/null &
while [ -z "$action" ]; do
    wait -n || true
done

trap '' USR1 USR2
printf '%s\n' "$action" > /run/kw-shutdown
exec /usr/lib/kw/shutdown
