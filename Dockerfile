FROM debian:trixie-slim AS omarchy-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl erofs-utils fakeroot gnupg libglib2.0-bin pacman-package-manager systemd xz-utils zstd \
    && rm -r /var/lib/apt/lists
WORKDIR /build
COPY scripts/build-omarchy.sh scripts/omarchy-packages.lock scripts/omarchy-disabled-build-hooks.txt ./scripts/
COPY src/guest/omarchy ./src/guest/omarchy
RUN bash scripts/build-omarchy.sh /out/omarchy-4.5.0-3.erofs

FROM scratch AS omarchy-image
COPY --from=omarchy-builder /out/ /

FROM node:24-bookworm-slim AS build
WORKDIR /app/code
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json tsconfig.server.json vite.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run fetch:distro && npm run build && npm prune --omit=dev
COPY LICENSE THIRD-PARTY.md ./
COPY docs/unkernel-third-party.md ./docs/

FROM cloudron/base:6.0.1 AS app
WORKDIR /app/code
ENV NODE_ENV=production PORT=3000
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chown=cloudron:cloudron /app/code/package.json /app/code/LICENSE /app/code/THIRD-PARTY.md ./
COPY --from=build --chown=cloudron:cloudron /app/code/dist ./dist
COPY --from=build --chown=cloudron:cloudron /app/code/node_modules ./node_modules
COPY --from=build --chown=cloudron:cloudron /app/code/docs ./docs
USER cloudron:cloudron
EXPOSE 3000
CMD ["/usr/local/bin/node", "dist/server/index.js"]

FROM app AS with-omarchy
COPY --from=omarchy-image --chown=cloudron:cloudron /omarchy-4.5.0-3.erofs ./dist/web/distros/

FROM app AS default
