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
# Decode the default theme on the build host and keep its aspect ratio.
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
chown -R 1000:1000 "$root/home/user"
chmod 750 "$root/home/user"
