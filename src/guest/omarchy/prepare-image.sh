#!/bin/bash
set -euo pipefail
umask 022
root=$1
here=$(cd "$(dirname "$0")" && pwd)

chmod 755 "$root" "$root/etc" "$root/var" "$root/var/lib" "$root/var/lib/pacman"
chmod 755 "$root/var/lib/pacman/local"
chmod 644 "$root/var/lib/pacman/local/ALPM_DB_VERSION"
install -Dm755 "$here/init.sh" "$root/usr/local/sbin/kw-init"
install -Dm755 "$here/poweroff.sh" "$root/usr/local/sbin/poweroff"
install -Dm644 "$here/session.lua" "$root/usr/local/share/kerndesk/omarchy.lua"
install -Dm755 "$here/kerndesk-set-theme.sh" "$root/usr/local/bin/kerndesk-set-theme"
install -Dm755 "$here/kerndesk-cycle-wallpaper.sh" "$root/usr/local/bin/kerndesk-cycle-wallpaper"
install -Dm755 "$here/kerndesk-launch-files.sh" "$root/usr/local/bin/kerndesk-launch-files"
install -Dm755 "$here/kerndesk-launch-browser.sh" "$root/usr/local/bin/kerndesk-launch-browser"
install -Dm755 "$here/../../../scripts/kerndesk-uwsm-app.sh" "$root/usr/local/bin/uwsm-app"
ln -sf uwsm-app "$root/usr/local/bin/uwsm"
install -Dm755 "$here/../../../scripts/kerndesk-xdg-terminal-exec.sh" "$root/usr/local/bin/xdg-terminal-exec"
install -Dm644 "$root/usr/share/omarchy/default/pacman/aarch64/pacman-stable.conf" "$root/etc/pacman.conf"
install -Dm644 "$root/usr/share/omarchy/default/pacman/aarch64/mirrorlist-stable" "$root/etc/pacman.d/mirrorlist"

# Populate TLS CA trust bundle from the build host so HTTPS (curl, git, pacman, Chromium) works immediately.
if [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    install -Dm644 /etc/ssl/certs/ca-certificates.crt "$root/etc/ca-certificates/extracted/tls-ca-bundle.pem"
    install -Dm644 /etc/ssl/certs/ca-certificates.crt "$root/etc/ca-certificates/extracted/ca-bundle.trust.crt"
fi

# Decode the default Tokyo Night wallpaper on the build host and keep its aspect ratio.
dwebp -quiet "$root/usr/share/omarchy/themes/tokyo-night/backgrounds/0-liftoff.webp" \
    -resize 0 800 -o "$root/usr/local/share/kerndesk/wallpaper.png"
install -dm755 "$root/dev" "$root/proc" "$root/sys" "$root/run" "$root/tmp" "$root/data" "$root/home/user"

# Arch's post-transaction sysusers hook normally runs inside the target.
cat > "$root/etc/sysusers.d/kerndesk.conf" <<'SYSUSERS'
g user 1000
u user 1000 "KernDesk" /home/user /bin/bash
m user wheel
m user audio
m user input
m user video
m user render
SYSUSERS
systemd-sysusers --root="$root"
glib-compile-schemas "$root/usr/share/glib-2.0/schemas"
update-desktop-database -q "$root/usr/share/applications"
XDG_DATA_DIRS="$root/usr/share" update-mime-database "$root/usr/share/mime"
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    for theme_dir in "$root"/usr/share/icons/*; do
        if [ -f "$theme_dir/index.theme" ]; then
            gtk-update-icon-cache -q -t -f "$theme_dir" || true
        fi
    done
fi
install -dm750 "$root/etc/sudoers.d"
printf 'user ALL=(ALL:ALL) NOPASSWD: ALL\n' > "$root/etc/sudoers.d/kerndesk"
chmod 440 "$root/etc/sudoers.d/kerndesk"
printf 'en_US.UTF-8 UTF-8\n' > "$root/etc/locale.gen"
printf 'LANG=C.UTF-8\n' > "$root/etc/locale.conf"
printf 'kerndesk\n' > "$root/etc/hostname"
printf '127.0.0.1 localhost kerndesk\n::1 localhost\n' > "$root/etc/hosts"
ln -sfn ../usr/lib/os-release "$root/etc/os-release"
# Unkernel accepts lowercase alphanumerics for the overlay directory name.
printf 'archomarchy\n' > "$root/usr/lib/kw-distro"
printf '%s\n' "$KERNDESK_OMARCHY_IMAGE_ID" > "$root/usr/lib/kw-image"
install -m644 /dev/null "$root/etc/machine-id"
cp -a "$root/etc/skel/." "$root/home/user/"

# Pre-bake user desktop defaults & Chromium flags so first boot is fast and Chromium works from any launcher.
install -dm755 \
    "$root/home/user/.config/omarchy" \
    "$root/home/user/Desktop" \
    "$root/home/user/Documents" \
    "$root/home/user/Downloads" \
    "$root/home/user/Music" \
    "$root/home/user/Pictures" \
    "$root/home/user/Public" \
    "$root/home/user/Templates" \
    "$root/home/user/Videos"
printf 'foot.desktop\n' > "$root/home/user/.config/xdg-terminals.list"
config="$root/home/user/.config/omarchy/shell.json"
# Keep upstream widgets, omitting background update probes and absent hardware.
jq '
  .idle = {"screensaver":0,"lock":0}
  | .dock.pinned = ["folio","chromium","foot","omacalc","omawrite"]
  | .bar.layout.centerEnd |= map(select(.id == "omarchy.elsewhen"))
  | .bar.layout.right |= map(select(.id == "omarchy.tray" or .id == "omarchy.keyboard-layout" or .id == "omarchy.monitor"))
' "$config" > "$config.tmp"
mv "$config.tmp" "$config"

# Filter only the pristine guest skeleton. Never remove existing user shortcuts.
launchers="$root/home/user/.local/share/applications"
install -d "$launchers" "$root/home/user/.local/share/kerndesk/default-launchers"
for entry in "$launchers"/*.desktop; do
    [ -f "$entry" ] || continue
    mv "$entry" "$root/home/user/.local/share/kerndesk/default-launchers/"
done
for name in footclient foot-server qv4l2 qvidcap org.quickshell gcr-viewer; do
    printf '[Desktop Entry]\nType=Application\nHidden=true\nNoDisplay=true\n' > "$launchers/$name.desktop"
done
# Install a plain executable so btop works without file capabilities.
install -m755 "$root/usr/bin/btop" "$root/usr/bin/btop.plain"
mv "$root/usr/bin/btop.plain" "$root/usr/bin/btop"
printf '%s\n' '--ozone-platform=wayland' '--no-first-run' > "$root/home/user/.config/chromium-flags.conf"
printf '\nPS1="\\W ❯ "\n' >> "$root/home/user/.bashrc"
cat > "$root/home/user/.config/user-dirs.dirs" <<'XDGDIRS'
XDG_DESKTOP_DIR="$HOME/Desktop"
XDG_DOWNLOAD_DIR="$HOME/Downloads"
XDG_TEMPLATES_DIR="$HOME/Templates"
XDG_PUBLICSHARE_DIR="$HOME/Public"
XDG_DOCUMENTS_DIR="$HOME/Documents"
XDG_MUSIC_DIR="$HOME/Music"
XDG_PICTURES_DIR="$HOME/Pictures"
XDG_VIDEOS_DIR="$HOME/Videos"
XDGDIRS
chown -R 1000:1000 "$root/home/user"
chmod 750 "$root/home/user"
