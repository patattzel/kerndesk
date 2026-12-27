#!/bin/bash
# Run as the signed-in desktop user, from the launcher or the Apps dialog.
set -eu
export LIBGL_ALWAYS_SOFTWARE=1
case "$1" in
  hype) export QT_QPA_PLATFORM=wayland QT_QUICK_BACKEND=software
        exec /usr/bin/hype open ;;
  omacharts|omafeed) export GDK_BACKEND=wayland GSK_RENDERER=cairo ;;
  omadesign) ;;
  *) exit 64 ;;
esac
exec "/usr/bin/$1"
