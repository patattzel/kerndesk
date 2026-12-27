#!/bin/bash
set -euo pipefail
umask 022
export LC_ALL=C

project=$(cd "$(dirname "$0")/.." && pwd)
output=${1:-"$project/public/distros/omarchy-4.6.3.erofs"}
cache=${KERNDESK_PACKAGE_CACHE:-"${XDG_CACHE_HOME:-$HOME/.cache}/kerndesk/omarchy"}
mkdir -p "$cache" "$(dirname "$output")"
export package_cache=$(realpath "$cache")
exec 9>"$package_cache/.build.lock"
flock -x 9
work=$(mktemp -d)
image=$(mktemp "$(dirname "$output")/.omarchy.XXXXXX")
export GNUPGHOME="$work/gnupg"
trap 'command -v gpgconf >/dev/null && gpgconf --kill all; find "$work" -depth -delete; if [ -e "$image" ]; then rm "$image"; fi' EXIT
mkdir -m 700 "$GNUPGHOME"

verify_hash() {
    printf '%s  %s\n' "$1" "$2" | sha256sum -c --status
}
download_package() {
    local repo=$1 filename=$2 sha=$3 base pkg
    case "$repo" in
        omarchy) base=https://pkgs.omarchy.org/stable/aarch64 ;;
        core|extra|alarm) base=https://arm-stable-mirror.omarchy.org/aarch64/$repo ;;
        *) echo "Unknown package archive: $repo" >&2; return 1 ;;
    esac
    if [[ ! "$filename" =~ ^[A-Za-z0-9_+.:-]+\.pkg\.tar\.(xz|zst)$ || ! "$sha" =~ ^[a-f0-9]{64}$ ]]; then
        echo "Invalid locked package: $filename" >&2
        return 1
    fi
    pkg="$package_cache/$filename"
    echo "Checking $filename"
    if ! verify_hash "$sha" "$pkg" 2>/dev/null; then
        curl --show-error --fail-with-body --proto '=https' --proto-redir '=https' --silent --location \
            --retry 3 --max-time 300 "$base/$filename" -o "$pkg.part"
        verify_hash "$sha" "$pkg.part"
        mv "$pkg.part" "$pkg"
    fi
    if [ ! -f "$pkg.sig" ]; then
        curl --show-error --fail-with-body --proto '=https' --proto-redir '=https' --silent --location \
            --retry 2 --max-time 60 "$base/$filename.sig" -o "$pkg.sig.part"
        mv "$pkg.sig.part" "$pkg.sig"
    fi
}
export -f verify_hash download_package
xargs -P 12 -n 3 bash -ec 'download_package "$@"' _ < "$project/scripts/omarchy-packages.lock"

# The lock pins the two keyring archives, including their trust and revocation lists.
keyrings="$work/keys/usr/share/pacman/keyrings"
mkdir "$work/keys"
tar -xf "$package_cache/archlinuxarm-keyring-20240419-2-any.pkg.tar.xz" -C "$work/keys" usr/share/pacman/keyrings
tar -xf "$package_cache/omarchy-keyring-20261203-2-any.pkg.tar.zst" -C "$work/keys" usr/share/pacman/keyrings
gpg --batch --no-default-keyring --keyring pubring.gpg --import "$keyrings"/{archlinuxarm,omarchy}.gpg
# These releases each have explicitly checked primary keys and no revocations.
for repo in archlinuxarm omarchy; do
    test ! -s "$keyrings/$repo-revoked"
done
printf '%s\n' '68B3537F39A313B3E574D06777193F152BDBE6A6:6:' '40DFB630FF42BCFFB047046CF0134EE680CAC571:6:' '0C370F6E842C95CE724A651F8421F6BC798B6132:6:' |
    gpg --batch --no-default-keyring --keyring pubring.gpg --import-ownertrust

cat > "$work/pacman.conf" <<CONF
[options]
Architecture = aarch64
SigLevel = Required
LocalFileSigLevel = Required
GPGDir = $GNUPGHOME
CONF
root="$work/root"
mkdir -p "$root/var/lib/pacman" "$root/var/cache/pacman/pkg" "$root/etc"
export KERNDESK_OMARCHY_IMAGE_ID=arch-omarchy:4.6.3-1-v4

# Mask the pinned image's hooks during the host-side transaction. Those hooks
# run ARM executables and assume an installed host. Prepare guest state below.
mkdir "$work/hooks"
while IFS= read -r hook; do ln -s /dev/null "$work/hooks/$hook"; done < "$project/scripts/omarchy-disabled-build-hooks.txt"
mapfile -t packages < <(awk -v cache="$package_cache/" '{print cache $2}' "$project/scripts/omarchy-packages.lock")

fakeroot -- bash -euo pipefail -c '
    config=$1 root=$2 hooks=$3 project=$4 image=$5
    shift 5
    pacman -U --config "$config" --root "$root" --hookdir "$hooks" --noscriptlet --noconfirm "$@" >&2
    install -d -m700 "$root/etc/pacman.d/gnupg"
    # Only public verification material is provisioned. No signing key.
    gpg --batch --no-default-keyring --keyring pubring.gpg --check-trustdb
    install -m644 "$GNUPGHOME/pubring.gpg" "$GNUPGHOME/trustdb.gpg" "$root/etc/pacman.d/gnupg/"
    bash "$project/src/guest/omarchy/prepare-image.sh" "$root" >&2
    mkfs.erofs --quiet -zzstd,level=3 -C65536 -L kwroot -T1796083200 "$image" "$root"
' _ "$work/pacman.conf" "$root" "$work/hooks" "$project" "$image" "${packages[@]}"
fsck.erofs "$image"
chmod 644 "$image"
mv "$image" "$output"
sha256sum "$output"
