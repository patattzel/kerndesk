#!/bin/bash
set -euo pipefail

export OMARCHY_PATH=/usr/share/omarchy
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display" 2>/dev/null || echo wayland-1)}"

theme="$(cat "$HOME/.local/state/omarchy/current/theme.name" 2>/dev/null || echo tokyo-night)"
bg_dir="$HOME/.local/state/omarchy/current/theme/backgrounds"
[ -d "$bg_dir" ] || bg_dir="$OMARCHY_PATH/themes/$theme/backgrounds"
[ -d "$bg_dir" ] || exit 0

mapfile -t files < <(find "$bg_dir" -maxdepth 1 -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' \) | sort)
[ "${#files[@]}" -gt 0 ] || exit 0

current="$(readlink -f "$HOME/.local/state/omarchy/current/background" 2>/dev/null || true)"
next="${files[0]}"
for i in "${!files[@]}"; do
  if [ "${files[$i]}" = "$current" ]; then
    next="${files[$(((i + 1) % ${#files[@]}))]}"
    break
  fi
done

ln -sfn "$next" "$HOME/.local/state/omarchy/current/background"

cache_dir="$HOME/.cache/kerndesk/wallpapers"
mkdir -p "$cache_dir"
render_bg="$next"
case "$next" in
  *.webp)
    cached="$cache_dir/${theme}-$(basename "$next" .webp).png"
    if [ ! -f "$cached" ] && command -v dwebp >/dev/null 2>&1; then
      dwebp -quiet "$next" -resize 0 900 -o "$cached.tmp" && mv "$cached.tmp" "$cached"
    fi
    [ -f "$cached" ] && render_bg="$cached"
    ;;
esac

if command -v swaybg >/dev/null 2>&1 && [ -f "$render_bg" ]; then
  pkill -x swaybg 2>/dev/null || true
  nice -n 5 swaybg --image "$render_bg" --mode fill >/dev/null 2>&1 &
fi
