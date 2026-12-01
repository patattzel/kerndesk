FROM debian:trixie-slim AS omarchy-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl desktop-file-utils erofs-utils fakeroot gnupg gtk-update-icon-cache libglib2.0-bin pacman-package-manager shared-mime-info systemd webp xz-utils zstd \
    && rm -r /var/lib/apt/lists
WORKDIR /build
COPY scripts/build-omarchy.sh scripts/omarchy-packages.lock scripts/omarchy-disabled-build-hooks.txt ./scripts/
COPY src/guest/omarchy ./src/guest/omarchy
RUN bash scripts/build-omarchy.sh /out/omarchy-4.5.0-3-desktop.erofs

FROM scratch AS omarchy-image
COPY --from=omarchy-builder /out/ /

FROM node:24-bookworm-slim AS build
WORKDIR /app/code
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json tsconfig.server.json vite.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev
COPY LICENSE THIRD-PARTY.md ./
COPY docs/unkernel-third-party.md ./docs/

FROM build AS debian-distro
RUN node scripts/fetch-distro.mjs

FROM cloudron/base:6.0.1 AS app
WORKDIR /app/code
ENV NODE_ENV=production PORT=3000
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chown=cloudron:cloudron /app/code/package.json /app/code/LICENSE /app/code/THIRD-PARTY.md ./
COPY --from=build --chown=cloudron:cloudron /app/code/dist ./dist
COPY --from=build --chown=cloudron:cloudron /app/code/node_modules ./node_modules
COPY --from=build --chown=cloudron:cloudron /app/code/docs ./docs
COPY --from=build /app/code/src/guest/omarchy/desktop.sh ./src/guest/omarchy/desktop.sh
COPY --from=build /app/code/scripts/cloudron-start.sh ./scripts/cloudron-start.sh
EXPOSE 3000
CMD ["/bin/sh", "/app/code/scripts/cloudron-start.sh"]

FROM app AS with-omarchy
COPY --from=omarchy-image --chown=cloudron:cloudron /omarchy-4.5.0-3-desktop.erofs ./dist/web/distros/

FROM app AS default
COPY --from=debian-distro --chown=cloudron:cloudron /app/code/public/distros/debian.erofs ./dist/web/distros/
