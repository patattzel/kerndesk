# syntax=docker/dockerfile:1

FROM debian:trixie-slim AS omarchy-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl desktop-file-utils erofs-utils fakeroot gnupg gtk-update-icon-cache libglib2.0-bin pacman-package-manager shared-mime-info systemd webp jq xz-utils zstd \
    && rm -r /var/lib/apt/lists
WORKDIR /build
COPY scripts/kerndesk-uwsm-app.sh scripts/kerndesk-xdg-terminal-exec.sh scripts/build-omarchy.sh scripts/omarchy-packages.lock scripts/omarchy-disabled-build-hooks.txt ./scripts/
COPY src/guest/omarchy/init.sh src/guest/omarchy/poweroff.sh src/guest/omarchy/prepare-image.sh src/guest/omarchy/kerndesk-*.sh ./src/guest/omarchy/
RUN --mount=type=cache,target=/root/.cache/kerndesk/omarchy bash scripts/build-omarchy.sh /out/omarchy-4.6.3.erofs

FROM scratch AS omarchy-image
COPY --from=omarchy-builder /out/ /

FROM node:24-bookworm-slim AS builder
WORKDIR /app/code

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts omarchy.html index.html logo.png ./
COPY src ./src
COPY scripts/cloudron-versions.mjs ./scripts/cloudron-versions.mjs

RUN mkdir -p public && cp logo.png public/logo.png
RUN npm run build && npm prune --omit=dev

FROM ghcr.io/linuxserver/baseimage-selkies:arch@sha256:929ce2762f90744529d9847eee8d076d16847a0c43b68193bf69e18278842c17 AS desktop-base

ARG OMARCHY_CHANNEL=rc
ENV OMARCHY_CHANNEL=${OMARCHY_CHANNEL} \
    NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    SELKIES_WEB_ROOT=/usr/share/selkies/web

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# 1. Pin pacman to Omarchy's official Arch mirror snapshot + [omarchy] repository
#    and mask limine/mkinitcpio boot hooks that cannot run inside containers.
RUN <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
inherited=$(grep -E '^NoExtract' /etc/pacman.conf || true)
case "${OMARCHY_CHANNEL}" in
  stable) mirror=stable-mirror.omarchy.org ;;
  edge)   mirror=mirror.omarchy.org ;;
  rc)     mirror=rc-mirror.omarchy.org ;;
  *) echo "Unsupported OMARCHY_CHANNEL=${OMARCHY_CHANNEL}" >&2; exit 1 ;;
esac

cat > /etc/pacman.conf <<PACMANCONF
[options]
HoldPkg = pacman glibc
Architecture = auto
CheckSpace
ParallelDownloads = 5
SigLevel = Required DatabaseOptional
LocalFileSigLevel = Optional

NoExtract = usr/share/libalpm/hooks/80-limine-efi-deploy.hook
NoExtract = usr/share/libalpm/hooks/10-limine-snapper-lock.hook
NoExtract = usr/share/libalpm/hooks/60-limine-mkinitcpio-remove-pre.hook
NoExtract = usr/share/libalpm/hooks/90-limine-mkinitcpio-remove-post.hook
NoExtract = etc/pacman.d/hooks/90-mkinitcpio-install.hook
NoExtract = etc/pacman.conf
${inherited}

[core]
Server = https://${mirror}/\$repo/os/\$arch

[extra]
Server = https://${mirror}/\$repo/os/\$arch

[multilib]
Server = https://${mirror}/\$repo/os/\$arch

[omarchy]
SigLevel = Optional TrustAll
Server = https://pkgs.omarchy.org/${OMARCHY_CHANNEL}/\$arch
PACMANCONF

pacman-key --init
pacman-key --populate archlinux
(pacman-key --keyserver hkps://keyserver.ubuntu.com --recv-keys 40DFB630FF42BCFFB047046CF0134EE680CAC571 \
  && pacman-key --lsign-key 40DFB630FF42BCFFB047046CF0134EE680CAC571) || true
pacman -Syy --noconfirm
OMARCHY_ALLOW_DIRECT_PACMAN=1 pacman -Syuu --noconfirm
EOF

# Refresh the package index even on a cached base. Require the native applications
# advertised by the dock and menu instead of substituting a terminal on failure.
ARG OMARCHY_MIN_VERSION=4.6.3
RUN set -euo pipefail; \
    OMARCHY_ALLOW_DIRECT_PACMAN=1 pacman -Syyu --noconfirm --needed \
      omarchy \
      omarchy-settings \
      folio omaview omawrite omacalc omacut \
      diffutils \
      nodejs \
      waybar \
      swaybg \
      fuzzel \
      mako \
      cliphist \
      grim \
      slurp \
      chromium \
      foot \
      neovim \
      btop \
      fastfetch \
      lazygit \
      bat \
      eza \
      fd \
      fzf \
      ripgrep \
      gum \
      jq \
      git \
      socat \
      inotify-tools \
      xdg-user-dirs \
      xdg-desktop-portal \
      xdg-desktop-portal-gtk \
      unzip \
      zip \
      ttf-jetbrains-mono-nerd \
      papirus-icon-theme \
      adwaita-icon-theme; \
    test "$(vercmp "$(pacman -Q omarchy | cut -d' ' -f2)" "$OMARCHY_MIN_VERSION")" -ge 0; \
    for app in folio omaview omawrite omacalc omacut; do command -v "$app" >/dev/null; done; \
    for pkg in omarchy-nvim omarchy-hyprland-titlebars; do \
      OMARCHY_ALLOW_DIRECT_PACMAN=1 pacman -S --noconfirm --needed "${pkg}" || echo "Optional package ${pkg} unavailable in ${OMARCHY_CHANNEL}, skipping"; \
    done; \
    node -e 'const major = Number(process.versions.node.split(".")[0]); if (major < 24) { console.error("Node >= 24 required, got", process.versions.node); process.exit(1); } console.log("Node OK:", process.versions.node);'; \
    test -f /usr/share/omarchy/version && echo "Omarchy version: $(cat /usr/share/omarchy/version)"; \
    rm -rf /var/cache/pacman/pkg/* /var/lib/pacman/sync/* /tmp/*

COPY vendor/wlrctl /tmp/wlrctl
RUN set -euo pipefail; \
    OMARCHY_ALLOW_DIRECT_PACMAN=1 pacman -Sy --noconfirm --needed \
      gcc \
      pkgconf \
      wayland \
      libxkbcommon \
      wl-clipboard; \
    if ! command -v wtype >/dev/null 2>&1; then \
      OMARCHY_ALLOW_DIRECT_PACMAN=1 pacman -S --noconfirm --needed wtype; \
    fi; \
    cd /tmp/wlrctl; \
    for proto in virtual-keyboard-unstable-v1 wlr-virtual-pointer-unstable-v1 wlr-foreign-toplevel-management-unstable-v1 wlr-output-management-unstable-v1; do \
      wayland-scanner private-code "protocol/${proto}.xml" "${proto}-protocol.c"; \
      wayland-scanner client-header "protocol/${proto}.xml" "include/${proto}-client-protocol.h"; \
    done; \
    gcc -O2 -std=c11 -DWLRCTL_VERSION='"0.2.2"' -DMEMFD_CREATE -Iinclude \
      main.c ascii_raw_keymap.c keyboard.c pointer.c toplevel.c output.c util.c \
      virtual-keyboard-unstable-v1-protocol.c \
      wlr-virtual-pointer-unstable-v1-protocol.c \
      wlr-foreign-toplevel-management-unstable-v1-protocol.c \
      wlr-output-management-unstable-v1-protocol.c \
      $(pkg-config --cflags --libs wayland-client xkbcommon) \
      -o /usr/bin/wlrctl; \
    chmod 0755 /usr/bin/wlrctl; \
    /usr/bin/wlrctl --version; \
    command -v wtype >/dev/null && command -v wl-copy >/dev/null && command -v grim >/dev/null; \
    rm -rf /tmp/wlrctl /var/cache/pacman/pkg/* /var/lib/pacman/sync/* /tmp/*

# 3. Pre-create the unprivileged `cloudron` gateway user and 256 isolated desktop pool users
#    (`omabox000`..`omabox255`, UID/GID 2000..2255) at build time so Cloudron's --read-only
#    root filesystem requires zero runtime mutations to /etc/passwd or /etc/group.
RUN set -euo pipefail; \
    rm -f /etc/sudoers.d/abc; \
    if ! getent group cloudron >/dev/null; then groupadd --system cloudron; fi; \
    if ! id -u cloudron >/dev/null 2>&1; then \
      useradd --system --gid cloudron --home-dir /app/data --shell /usr/bin/nologin cloudron; \
    fi; \
    for i in $(seq -w 0 255); do \
      uid=$((2000 + 10#$i)); \
      user="omabox${i}"; \
      groupadd --gid "${uid}" "${user}"; \
      useradd --uid "${uid}" --gid "${uid}" --no-create-home \
        --home-dir "/app/data/users/${user}" \
        --shell /usr/bin/bash "${user}"; \
      passwd -l "${user}" >/dev/null 2>&1 || true; \
    done

# Install the matching upstream Selkies server and browser client. Keep the
# gateway's authenticated static root separate from the server's Unix socket.
RUN <<'EOF'
set -euo pipefail
base=https://github.com/selkies-project/selkies/releases/download/2.3.2/selkies-2.3.2
curl -fsSL --retry 4 "$base-x86_64-linux-gnu.tar.gz" -o /tmp/server.tgz
curl -fsSL --retry 4 "$base.tar.gz" -o /tmp/client.tgz
echo '781328904f983c90be4971f82d9f4202e6507c5ebc0115eda7a7620a5ef35ae1  /tmp/server.tgz' | sha256sum -c -
echo '9ebcf307e8d769da53f12b1d70cc820a1c780fe970b2786a57828c2f97dc98ec  /tmp/client.tgz' | sha256sum -c -
rm -rf /usr/share/selkies/web /usr/share/selkies/selkies-dashboard
mkdir -p /opt/kerndesk-selkies /usr/share/selkies/web
tar xzf /tmp/server.tgz -C /opt/kerndesk-selkies --strip-components=1 --no-same-owner
tar xzf /tmp/client.tgz -C /usr/share/selkies/web --strip-components=3 --no-same-owner selkies-2.3.2/dist/web
test -s /usr/share/selkies/web/index.html
test -x /opt/kerndesk-selkies/bin/selkies
rm /tmp/server.tgz /tmp/client.tgz
EOF

# Arch ships btop with file capabilities that are outside Cloudron's bounding
# set. Strip them in the image so ordinary desktop users can run the monitor.
RUN set -euo pipefail; \
    caps=$(getcap /usr/bin/btop); \
    if [ -n "$caps" ]; then setcap -r /usr/bin/btop; fi; \
    test -z "$(getcap /usr/bin/btop)"; \
    setpriv --reuid=2000 --regid=2000 --clear-groups --no-new-privs /usr/bin/btop --version

# Install the opt-in apps at build time. Only per-profile entries are visible
# to the launcher. Never run package management from a desktop session.
COPY scripts/catalog.sha256 /tmp/catalog.sha256
RUN <<'EOF'
set -euo pipefail
cd /tmp
while read -r hash archive; do
  curl -fsSL --retry 4 "https://pkgs.omarchy.org/${OMARCHY_CHANNEL}/x86_64/$archive" -o "$archive"
done < catalog.sha256
sha256sum --check catalog.sha256
export OMARCHY_ALLOW_DIRECT_PACMAN=1
pacman -Sy --noconfirm --needed vulkan-swrast
pacman -U --noconfirm --needed ./*.pkg.tar.zst
mkdir -p /usr/share/kerndesk/catalog
for entry in hype com.jorgemanrubia.Omacharts io.github.pch.Omafeed omadesign; do
  case "$entry" in
    hype) name=Hype ;;
    com.jorgemanrubia.Omacharts) name=OmaCharts ;;
    io.github.pch.Omafeed) name=OmaFeed ;;
    omadesign) name=OmaDesign ;;
  esac
  id=${name,,}
  test -x "/usr/bin/$id"
  rm "/usr/share/applications/$entry.desktop"
  printf '[Desktop Entry]\nType=Application\nName=%s\nIcon=%s\nExec=/usr/local/bin/kerndesk-catalog-app %s\n' "$name" "$entry" "$id" > "/usr/share/kerndesk/catalog/$id.desktop"
  cp "/usr/share/icons/hicolor/scalable/apps/$entry.svg" "/usr/share/kerndesk/catalog/$id.svg"
done
rm -rf /var/cache/pacman/pkg/* /var/lib/pacman/sync/* ./*.pkg.tar.zst catalog.sha256
EOF
# Cloudron cannot grant the nested namespaces required for WebKit's sandbox.
# Keep the sandbox policy intact. Render articles using OmaFeed's own readable
# text formatter and GTK, and exercise a real fixture article before shipping.
FROM desktop-base AS feed-builder
COPY scripts/omafeed-gtk.patch /tmp/reader.patch
RUN <<'EOF'
set -euo pipefail
export OMARCHY_ALLOW_DIRECT_PACMAN=1
pacman -Sy --needed --noconfirm rust git patch pkgconf xorg-server-xvfb xorg-xauth
mkdir /tmp/omafeed
cd /tmp/omafeed
curl -fsSL --retry 4 https://codeload.github.com/pch/omafeed/tar.gz/refs/tags/v0.3.2 -o src.tgz
echo '198f9ec94fcb475a0c955943ff3029d9e25d0bc86a897077b868282bd987476d  src.tgz' | sha256sum -c -
tar -xzf src.tgz --strip-components=1 --no-same-owner
patch --fuzz=0 -p1 < /tmp/reader.patch
export CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false
export CARGO_PROFILE_DEV_OPT_LEVEL=1
cargo build --locked -p omafeed --bin omafeed
install -Dm755 target/debug/omafeed /out/omafeed
export GDK_BACKEND=x11 GSK_RENDERER=cairo GTK_A11Y=none
dbus-run-session -- xvfb-run -a cargo test --locked -p omafeed --features test-support --test desktop_smoke -- --ignored
rm -rf /tmp/omafeed /var/cache/pacman/pkg/* "$HOME/.cargo"
EOF

FROM desktop-base AS with-omarchy
COPY --from=feed-builder /out/omafeed /usr/bin/omafeed
COPY --chmod=755 scripts/kerndesk-catalog-app.sh /usr/local/bin/kerndesk-catalog-app

WORKDIR /app/code
COPY --from=builder /app/code/package.json ./
COPY --from=builder /app/code/node_modules ./node_modules
COPY --from=builder /app/code/dist ./dist
RUN mkdir -p dist/web/catalog && cp /usr/share/kerndesk/catalog/*.svg dist/web/catalog/
COPY logo.png /usr/share/selkies/web/icon.png
COPY logo.png /usr/share/selkies/web/favicon.ico
COPY scripts/cloudron-start.sh /app/code/scripts/cloudron-start.sh
COPY scripts/kerndesk-user-session.sh /usr/local/bin/kerndesk-user-session.sh
COPY scripts/kerndesk-labwc-autostart.sh /usr/local/bin/kerndesk-labwc-autostart.sh
COPY scripts/kerndesk-apply-theme.sh /usr/local/bin/kerndesk-apply-theme.sh
COPY scripts/kerndesk-chromium.sh /usr/local/bin/chromium
COPY scripts/kerndesk-uwsm-app.sh /usr/local/bin/uwsm-app
COPY scripts/kerndesk-xdg-terminal-exec.sh /usr/local/bin/xdg-terminal-exec
COPY container/skel /usr/share/kerndesk/skel

RUN chmod 0755 \
    /app/code/scripts/cloudron-start.sh \
    /usr/local/bin/kerndesk-user-session.sh \
    /usr/local/bin/kerndesk-labwc-autostart.sh \
    /usr/local/bin/kerndesk-apply-theme.sh \
    /usr/local/bin/chromium \
    /usr/local/bin/uwsm-app \
    /usr/local/bin/xdg-terminal-exec \
  && ln -sf /usr/local/bin/uwsm-app /usr/local/bin/uwsm \
  && mkdir -p /app/data /run/kerndesk /usr/share/kerndesk /usr/local/share/applications \
  && for app in \
      "footclient.desktop" "foot-server.desktop" "cmake-gui.desktop" \
      "cups.desktop" "limine-snapper-restore.desktop" "uuctl.desktop" \
      "xgps.desktop" "xgpsspeed.desktop" "qdbusviewer.desktop" \
      "linguist.desktop" "assistant.desktop" "designer.desktop" \
      "avahi-discover.desktop" \
      "bssh.desktop" \
      "bvnc.desktop" \
      "qv4l2.desktop" \
      "qvidcap.desktop" \
      "xterm.desktop" \
      "uxterm.desktop" \
      "st.desktop" \
      "lstopo.desktop"; do \
      printf '[Desktop Entry]\nType=Application\nHidden=true\nNoDisplay=true\n' > "/usr/local/share/applications/${app}"; \
    done \
  && pacman -Q omarchy | awk '{print $2}' | sed 's/-[^-]*$//' > /usr/share/kerndesk/omarchy-version \
  && echo "Recorded Omarchy package version: $(cat /usr/share/kerndesk/omarchy-version)" \
  && chown -R root:root /app/code /usr/share/kerndesk /usr/local/share/applications

COPY --from=omarchy-image /omarchy-4.6.3.erofs /usr/share/kerndesk/omarchy-4.6.3.erofs

RUN cd /usr/share/kerndesk && sha256sum omarchy-4.6.3.erofs | cut -d" " -f1 > omarchy-4.6.3.erofs.sha256

# Override LinuxServer's s6-overlay entrypoint so Cloudron runs our privilege-separated
# spawner daemon + unprivileged cloudron OIDC gateway cleanly on a --read-only rootfs.
ENTRYPOINT []
EXPOSE 3000
CMD ["/app/code/scripts/cloudron-start.sh"]
