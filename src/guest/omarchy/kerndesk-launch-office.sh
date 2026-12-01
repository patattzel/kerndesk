#!/bin/sh
set -eu
export XDG_SESSION_TYPE=wayland
export XDG_CURRENT_DESKTOP=Hyprland
export GDK_BACKEND=wayland
export SAL_USE_VCLPLUGIN="${SAL_USE_VCLPLUGIN:-gtk3}"
export GTK_USE_PORTAL=0
exec libreoffice --norestore --nologo "$@"
