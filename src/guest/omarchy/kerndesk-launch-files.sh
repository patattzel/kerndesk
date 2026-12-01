#!/bin/sh
set -eu
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=Hyprland
export GDK_BACKEND=wayland
export GSK_RENDERER="${GSK_RENDERER:-cairo}"
export GDK_DEBUG="${GDK_DEBUG:-no-portals}"
export ADW_DISABLE_PORTAL=1
export GTK_USE_PORTAL=0
export GTK_A11Y=none
exec nautilus --new-window "$@"
