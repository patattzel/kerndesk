#!/usr/bin/env bash
set -euo pipefail

THEME="${1:-tokyo-night}"
NO_RELOAD="${2:-}"
THEMES_DIR="/usr/share/omarchy/themes"
THEME_DIR="${THEMES_DIR}/${THEME}"

if [[ ! "${THEME}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]]; then
  echo "Invalid theme name: ${THEME}" >&2
  exit 1
fi

BG="#1a1b26"
FG="#c0caf5"
ACCENT="#7aa2f7"
SURFACE="#24283b"
WALLPAPER=""

if [ -d "${THEME_DIR}" ]; then
  # Extract colors from Omarchy theme metadata (colors.toml, alacritty.toml, waybar.css, or hyprland.conf).
  extract_hex() {
    local pattern="$1"
    shift
    local f match
    for f in "$@"; do
      [ -f "${f}" ] || continue
      match=$(grep -iEo "${pattern}" "${f}" | head -n 1 || true)
      if [ -n "${match}" ]; then
        echo "${match}" | grep -Eo '[0-9a-fA-F]{6}' | head -n 1
        return 0
      fi
    done
    return 1
  }

  FOUND_BG=$(extract_hex 'background[^#0-9a-fA-F]*#?[0-9a-fA-F]{6}' \
    "${THEME_DIR}/colors.toml" "${THEME_DIR}/alacritty.toml" "${THEME_DIR}/waybar.css" || true)
  FOUND_FG=$(extract_hex 'foreground[^#0-9a-fA-F]*#?[0-9a-fA-F]{6}' \
    "${THEME_DIR}/colors.toml" "${THEME_DIR}/alacritty.toml" "${THEME_DIR}/waybar.css" || true)
  FOUND_ACCENT=$(extract_hex '(accent|color4|blue)[^#0-9a-fA-F]*#?[0-9a-fA-F]{6}' \
    "${THEME_DIR}/colors.toml" "${THEME_DIR}/alacritty.toml" "${THEME_DIR}/waybar.css" || true)

  [ -n "${FOUND_BG}" ] && BG="#${FOUND_BG,,}"
  [ -n "${FOUND_FG}" ] && FG="#${FOUND_FG,,}"
  [ -n "${FOUND_ACCENT}" ] && ACCENT="#${FOUND_ACCENT,,}"

  # Pick the first static wallpaper image from the theme's backgrounds directory.
  if [ -d "${THEME_DIR}/backgrounds" ]; then
    WALLPAPER=$(find "${THEME_DIR}/backgrounds" -maxdepth 1 -type f \
      \( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' -o -iname '*.webp' \) \
      | sort | head -n 1 || true)
  fi
fi

mkdir -p "${HOME}/.config/waybar" "${HOME}/.config/foot" "${HOME}/.config/fuzzel" \
  "${HOME}/.config/omarchy/current"

# Update Omarchy's current theme symlink so Omarchy apps & Hyprland pick it up natively.
if [ -d "${THEME_DIR}" ]; then
  ln -sfn "${THEME_DIR}" "${HOME}/.config/omarchy/current/theme"
  if [ -n "${WALLPAPER}" ]; then
    ln -sfn "${WALLPAPER}" "${HOME}/.config/omarchy/current/background"
  fi
fi

# The Arch skeleton carries an absolute Neovim link into /etc/skel. Only
# repair that exact symlink, as the desktop user. Preserve custom files.
nvim_theme="${HOME}/.config/nvim/lua/plugins/theme.lua"
if [ -L "$nvim_theme" ] && \
  [ "$(readlink "$nvim_theme")" = /etc/skel/.local/state/omarchy/current/theme/neovim.lua ] && \
  [ -f "${HOME}/.config/omarchy/current/theme/neovim.lua" ]; then
  ln -sfn ../../../omarchy/current/theme/neovim.lua "$nvim_theme"
fi

# Persist resolved theme variables for labwc autostart & live reloads.
cat > "${HOME}/.config/kerndesk-theme.env" <<EOF
KERNDESK_THEME_NAME="${THEME}"
KERNDESK_THEME_BG="${BG}"
KERNDESK_THEME_FG="${FG}"
KERNDESK_THEME_ACCENT="${ACCENT}"
KERNDESK_THEME_WALLPAPER="${WALLPAPER}"
EOF

# Write Waybar theme color tokens.
cat > "${HOME}/.config/waybar/theme.css" <<EOF
@define-color bg ${BG};
@define-color surface ${SURFACE};
@define-color fg ${FG};
@define-color accent ${ACCENT};
EOF

# Write Foot terminal theme colors (Foot 1.25+ uses [colors-dark]).
BG_HEX="${BG#\#}"
FG_HEX="${FG#\#}"
ACCENT_HEX="${ACCENT#\#}"
cat > "${HOME}/.config/foot/theme.ini" <<EOF
[colors-dark]
background=${BG_HEX}
foreground=${FG_HEX}
regular4=${ACCENT_HEX}
bright4=${ACCENT_HEX}
EOF

# Write Fuzzel launcher theme colors.
cat > "${HOME}/.config/fuzzel/theme.ini" <<EOF
[colors]
background=${BG_HEX}ee
text=${FG_HEX}ff
match=${ACCENT_HEX}ff
selection=${ACCENT_HEX}33
selection-text=${FG_HEX}ff
border=${ACCENT_HEX}ff
EOF

if [ "${NO_RELOAD}" = "--no-reload" ]; then
  exit 0
fi

# If Omarchy's official theme switcher is installed and Hyprland is active, run it too.
if [ "${XDG_CURRENT_DESKTOP:-}" = Hyprland ] && command -v omarchy-theme-set >/dev/null 2>&1 && [ -d "${THEME_DIR}" ]; then
  omarchy-theme-set "${THEME}" >/dev/null 2>&1 || true
fi

# Live-reload swaybg and waybar in labwc sessions.
if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -S "${XDG_RUNTIME_DIR}/${WAYLAND_DISPLAY:-wayland-0}" ]; then
  if command -v swaybg >/dev/null 2>&1; then
    pkill -u "${USER}" -x swaybg 2>/dev/null || true
    if [ -n "${WALLPAPER}" ] && [ -f "${WALLPAPER}" ]; then
      nohup swaybg -i "${WALLPAPER}" -m fill >/dev/null 2>&1 &
    else
      nohup swaybg -c "${BG}" >/dev/null 2>&1 &
    fi
  fi
  # Waybar watches the imported theme.css. A full SIGUSR2 reload tears down
  # the click handlers and can kill apps they launched, including editors.
fi
