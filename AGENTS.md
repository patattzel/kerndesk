# KernDesk contributor instructions

- Keep KernDesk independent. Preserve upstream licenses and attribution in
  `THIRD-PARTY.md` for Selkies (MPL-2.0), LinuxServer.io baseimage-selkies,
  and Omarchy (MIT).
- Run native x86_64 Arch Linux + Omarchy 4.6 inside the Cloudron container via
  Selkies 2.2 (`pixelflux` headless Wayland + WebCodecs over HTTPS WebSockets)
  so every browser (Safari, Chrome, Firefox, iPadOS) gets 60 FPS website-like
  responsiveness without WASM CPU emulation.
- Keep strict privilege separation and Cloudron `--read-only` rootfs
  compatibility:
  - The public HTTP/WebSocket OIDC gateway runs unprivileged as `cloudron`.
  - A minimal privileged spawner daemon listens ONLY on
    `/run/kerndesk/spawner.sock` (`0660 root:cloudron`), never on TCP, and
    never sources user-writable shell scripts.
  - Each verified Cloudron OIDC `[iss, sub]` maps to a persistent isolated
    Linux account (`omabox000`–`omabox255`, UID/GID `2000`–`2255`), a
    `chmod 700` home under `/app/data/users/`, `--no-new-privs` via `setpriv`,
    and a kernel-DAC-isolated Selkies Unix socket (`02750 <uid>:cloudron`).
  - Keep `/app/data` 100% natively backed up by Cloudron.
- Preserve `KERNDESK_LOCAL=1` for local development and container smoke tests.
- Use TypeScript with Node 24+ and Vite.
- Run `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, and
  `npm run cloudron:verify` before proposing a change.
- Never publish a Cloudron catalog version that points to an unbuilt or
  untested image; let `.github/workflows/release.yml` build, smoke-test, push
  the GHCR digest, and update `CloudronVersions.json`.
