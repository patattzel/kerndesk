# KernDesk Architecture (`v0.2.0`)

KernDesk runs native x86_64 Arch Linux + Omarchy 4.6 desktops inside a Cloudron `--read-only` container with strict privilege separation and per-user Linux kernel DAC isolation.

## Process & Security Boundaries

```text
Browser (Safari / Chrome / Firefox / iPadOS)
  │  HTTPS + WebSockets (WebCodecs H.264/VP9 + Opus + Clipboard)
  ▼
Cloudron NGINX Reverse Proxy (:443 -> :3000)
  │
  ▼
[cloudron (unprivileged)]  Node.js 24 OIDC Gateway (dist/server/index.js)
  ├── Cloudron OIDC SSO (PKCE S256, state, nonce, RS256 JWKS, __Host- cookie)
  ├── Origin enforcement on all state-changing POSTs and WebSocket upgrades
  ├── Cookie stripping before proxying to upstream Selkies
  ├── Idle Reaper (stops sessions with 0 active WS clients after idle timeout)
  │
  ├── JSON-RPC over /run/kerndesk/spawner.sock (0660 root:cloudron)
  │     ▼
  │   [root (no network sockets)]  Session Spawner Daemon (dist/server/spawner-daemon.js)
  │     ├── Persistent OIDC storageId -> slot mapping in /app/data/users.json (0600 root:root)
  │     ├── Deterministic pre-built pool accounts omabox000..omabox255 (UID/GID 2000..2255)
  │     └── Spawns each user via:
  │           setpriv --reuid=<uid> --regid=<gid> --clear-groups --no-new-privs
  │
  └── Zero-copy HTTP + WS proxy over /run/kerndesk/sockets/omaboxNNN/selkies.sock
        (directory 02750 <uid>:cloudron, socket 0660 <uid>:cloudron -> unreachable by other users)
        ▼
      [omaboxNNN (UID 2000+, --no-new-privs, no sudo)]
        ├── Private HOME: /app/data/users/omaboxNNN (0700 <uid>:<gid>, natively backed up by Cloudron)
        ├── Private XDG_RUNTIME_DIR: /run/kerndesk/runtime/omaboxNNN (0700 <uid>:<gid>)
        ├── Private session dbus-daemon + PulseAudio null sinks (output & input)
        ├── Selkies 2.2 (pixelflux headless Smithay Wayland compositor -> wayland-1)
        └── Nested Wayland Desktop:
              ├── Omarchy 4.6 Studio (labwc + pixman 60 FPS + Waybar + swaybg + Fuzzel + Foot + Folio + Chromium)
              └── Omarchy 4.6 Tiling (Hyprland + Quickshell, with automatic fallback to labwc)
```

## Read-Only Root Filesystem Compatibility

Cloudron mounts container root filesystems `--read-only` with writable `/app/data`, `/run`, and `/tmp`.

- All 256 pool accounts (`omabox000`–`omabox255`) and `cloudron` are created at `docker build` time so `/etc/passwd` and `/etc/group` never need runtime modification.
- LinuxServer's single-user `s6-overlay` entrypoint is replaced (`ENTRYPOINT []`) by `/app/code/scripts/cloudron-start.sh`.
- `/app/data/config.env` is parsed strictly as `KEY=VALUE` by Node.js (never sourced as shell by `root`).
- All user data lives under `/app/data/users/omaboxNNN` and is backed up and restored natively by Cloudron's `localstorage` addon without custom backup scripts.
