#!/usr/bin/env bash
set -euo pipefail

# Autostarted inside labwc (WAYLAND_DISPLAY is labwc's nested Wayland socket, e.g. wayland-0).
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/usr/bin:/bin"

THEME_STATE="${HOME}/.config/kerndesk-theme.env"
if [ -f "${THEME_STATE}" ]; then
  # shellcheck disable=SC1090
  . "${THEME_STATE}"
fi

BG_COLOR="${KERNDESK_THEME_BG:-#1a1b26}"
WALLPAPER="${KERNDESK_THEME_WALLPAPER:-}"

# Set Omarchy 4.6 wallpaper (or solid theme background fallback).
if command -v swaybg >/dev/null 2>&1; then
  if [ -n "${WALLPAPER}" ] && [ -f "${WALLPAPER}" ]; then
    swaybg -i "${WALLPAPER}" -m fill >/dev/null 2>&1 &
  else
    swaybg -c "${BG_COLOR}" >/dev/null 2>&1 &
  fi
fi

# Launch Omarchy-themed top bar (Waybar).
if command -v waybar >/dev/null 2>&1; then
  waybar >/dev/null 2>&1 &
fi

# Launch lightweight Wayland notification daemon.
if command -v mako >/dev/null 2>&1; then
  mako >/dev/null 2>&1 &
fi

# Keep Wayland clipboard contents alive after source app closes.
if command -v wl-paste >/dev/null 2>&1; then
  wl-paste --watch cliphist store >/dev/null 2>&1 &
fi
