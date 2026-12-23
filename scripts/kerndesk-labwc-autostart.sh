#!/usr/bin/env bash
set -euo pipefail

# Autostarted inside labwc (WAYLAND_DISPLAY is labwc's nested Wayland socket, e.g. wayland-0).
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/usr/bin:/bin"
export XDG_DATA_DIRS="/usr/local/share:/usr/share"

if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -n "${WAYLAND_DISPLAY:-}" ]; then
  printf '%s\n' "${WAYLAND_DISPLAY}" > "${XDG_RUNTIME_DIR}/app-wayland-display"
fi

THEME_STATE="${HOME}/.config/kerndesk-theme.env"
if [ -f "${THEME_STATE}" ]; then
  # shellcheck disable=SC1090
  . "${THEME_STATE}"
fi

BG_COLOR="${KERNDESK_THEME_BG:-#1a1b26}"
WALLPAPER="${KERNDESK_THEME_WALLPAPER:-}"

# Start xdg-desktop-portal + GTK portal backend so Omawrite, Omaview, Chromium, and
# all Wayland apps get working native File Open/Save dialogs (org.freedesktop.portal.FileChooser).
if [ -x /usr/lib/xdg-desktop-portal-gtk ]; then
  /usr/lib/xdg-desktop-portal-gtk >/dev/null 2>&1 &
fi
if [ -x /usr/lib/xdg-desktop-portal ]; then
  (sleep 0.4; exec /usr/lib/xdg-desktop-portal -r) >/dev/null 2>&1 &
fi

# Set Omarchy 4.6 wallpaper (or solid theme background fallback).
if command -v swaybg >/dev/null 2>&1; then
  if [ -n "${WALLPAPER}" ] && [ -f "${WALLPAPER}" ]; then
    swaybg -i "${WALLPAPER}" -m fill >/dev/null 2>&1 &
  else
    swaybg -c "${BG_COLOR}" >/dev/null 2>&1 &
  fi
fi

# Launch clean minimal Omarchy 4.6 top bar AND floating Omarchy bottom glass dock.
if command -v waybar >/dev/null 2>&1; then
  waybar -c "${HOME}/.config/waybar/config.jsonc" -s "${HOME}/.config/waybar/style.css" >/dev/null 2>&1 &
  if [ -f "${HOME}/.config/waybar/dock.jsonc" ]; then
    waybar -c "${HOME}/.config/waybar/dock.jsonc" -s "${HOME}/.config/waybar/dock.css" >/dev/null 2>&1 &
  fi
fi

# Launch lightweight Wayland notification daemon.
if command -v mako >/dev/null 2>&1; then
  mako >/dev/null 2>&1 &
fi

# Keep Wayland clipboard contents alive after source app closes.
if command -v wl-paste >/dev/null 2>&1 && command -v cliphist >/dev/null 2>&1; then
  wl-paste --watch cliphist store >/dev/null 2>&1 &
fi
