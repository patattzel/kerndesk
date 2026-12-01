#!/bin/bash
set -euo pipefail

theme="${1:-}"
if [[ -z "$theme" || ! "$theme" =~ ^[a-z0-9][a-z0-9-]{0,47}$ ]]; then
  echo "Usage: kerndesk-set-theme <theme-name>" >&2
  exit 1
fi

export OMARCHY_PATH=/usr/share/omarchy
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display" 2>/dev/null || echo wayland-1)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/kerndesk-bus}"
for s in "$XDG_RUNTIME_DIR"/hypr/*/.socket.sock; do
  if [ -S "$s" ]; then
    d="${s%/*}"
    export HYPRLAND_INSTANCE_SIGNATURE="${d##*/}"
    break
  fi
done

if [ ! -d "$OMARCHY_PATH/themes/$theme" ] && [ ! -d "$HOME/.config/omarchy/themes/$theme" ]; then
  echo "Unknown Omarchy theme: $theme" >&2
  exit 1
fi

OMARCHY_THEME_HEADLESS=1 omarchy-theme-set "$theme"

# Decode WebP wallpapers into cached PNG for instant swaybg rendering
bg_link="$HOME/.local/state/omarchy/current/background"
bg_file="$(readlink -f "$bg_link" 2>/dev/null || true)"
render_bg=""
cache_dir="$HOME/.cache/kerndesk/wallpapers"
mkdir -p "$cache_dir"

if [ -n "$bg_file" ] && [ -f "$bg_file" ]; then
  case "$bg_file" in
    *.png|*.jpg|*.jpeg)
      render_bg="$bg_file"
      ;;
    *.webp)
      cached="$cache_dir/${theme}-$(basename "$bg_file" .webp).png"
      if [ ! -f "$cached" ] && command -v dwebp >/dev/null 2>&1; then
        dwebp -quiet "$bg_file" -resize 0 900 -o "$cached.tmp" && mv "$cached.tmp" "$cached"
      fi
      [ -f "$cached" ] && render_bg="$cached"
      ;;
  esac
fi
[ -n "$render_bg" ] || render_bg=/usr/local/share/kerndesk/wallpaper.png

if command -v swaybg >/dev/null 2>&1 && [ -f "$render_bg" ]; then
  pkill -x swaybg 2>/dev/null || true
  nice -n 5 swaybg --image "$render_bg" --mode fill >/dev/null 2>&1 &
fi

# Reload Hyprland config cleanly so border/window colors update live
if command -v hyprctl >/dev/null 2>&1; then
  hyprctl -i 0 reload config-only >/dev/null 2>&1 || true
fi
