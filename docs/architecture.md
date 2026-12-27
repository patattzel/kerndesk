# KernDesk architecture (0.4.0)

## Browser guest

[Omarchy in the browser](./guide/browser.md) boots a WebAssembly Linux kernel with unkernel. The gateway verifies the browser session for every range request, requires same-origin writes, and fences a single disk writer per account. Changes go into a sparse staging file. A completed save replaces the disk with a same-directory rename. The server never mounts guest filesystems. The Wisp upgrade requires a valid session, origin and lease. The gateway resolves names and connects to validated numeric addresses. Agent tokens cannot access this API.

## Studio

KernDesk runs native x86_64 Arch Linux + Omarchy 4.6 desktops inside a Cloudron `--read-only` container with strict privilege separation and per-user Linux kernel DAC isolation.

## Process & Security Boundaries

```text
Browser (Safari / Chrome / Firefox / iPadOS)
  │  HTTPS + WebSockets (WebCodecs H.264/VP9 + Opus + Clipboard)
  ▼
Cloudron NGINX Reverse Proxy (:443 -> :3000)
  │
  ▼
[cloudron (unprivileged)]  Node.js 24+ OIDC Gateway (dist/server/index.js)
  ├── Cloudron OIDC SSO (PKCE S256, state, nonce, RS256 JWKS, __Host- cookie)
  ├── Session origin checks and scoped bearer tokens for REST, PTY and MCP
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
  └── HTTP + WS proxy over /run/kerndesk/sockets/omaboxNNN/selkies.sock
        (directory 02750 <uid>:cloudron, socket 0660 <uid>:cloudron -> unreachable by other users)
        ▼
      [omaboxNNN (UID 2000+, --no-new-privs, no sudo)]
        ├── Private HOME: /app/data/users/omaboxNNN (0700 <uid>:<gid>, natively backed up by Cloudron)
        ├── Private XDG_RUNTIME_DIR: /run/kerndesk/runtime/omaboxNNN (0700 <uid>:<gid>)
        ├── Private session dbus-daemon + PulseAudio null sinks (output & input)
        ├── Selkies 2.3.2 (pixelflux headless Smithay Wayland compositor -> wayland-1)
        └── Nested Wayland Desktop:
              ├── Omarchy 4.6 Studio (labwc + pixman + Waybar + swaybg + Fuzzel + Foot + Folio + Chromium)
              └── Experimental Hyprland (early startup failure falls back to labwc)
```

## Display and controls

Selkies owns the capture socket on `wayland-1`. The user session records the inner display in `$XDG_RUNTIME_DIR/app-wayland-display`. Native applications, input and screenshots must target that inner compositor. The browser can resize a stream only when the server leaves manual width and height unset.

Studio is the default. KernDesk tracks the preferred and active compositor separately. A theme or compositor status update keeps the existing browser frame connected. A replacement session with a different start time gets a fresh frame.

See [compatibility notes](compatibility.md) for keyboard and display settings, application launchers and the limits of browser isolation.

## Read-Only Root Filesystem Compatibility

Cloudron mounts container root filesystems `--read-only` with writable `/app/data`, `/run`, and `/tmp`.

- All 256 pool accounts (`omabox000`–`omabox255`) and `cloudron` are created at `docker build` time so `/etc/passwd` and `/etc/group` never need runtime modification.
- LinuxServer's single-user `s6-overlay` entrypoint is replaced (`ENTRYPOINT []`) by `/app/code/scripts/cloudron-start.sh`.
- `/app/data/config.env` is parsed strictly as `KEY=VALUE` by Node.js (never sourced as shell by `root`).
- All user data lives under `/app/data/users/omaboxNNN` and is backed up and restored natively by Cloudron's `localstorage` addon without custom backup scripts.

## App catalog

The Docker build checks the four Omarchy package archives against `scripts/catalog.sha256`. It moves the launchers out of the shared application search path and creates fixed entries in `/usr/share/kerndesk/catalog/`. Keep these paths stable across upgrades.

The browser lists shortcuts with `GET /api/desktop/apps` and sends an app ID and `add`, `remove` or `open` to the same URL with POST. Both routes require a running desktop and an interactive session. Mutations require a matching origin on Cloudron. API tokens cannot call these routes. Existing command-execution permissions still allow users to run software as their own account.

The spawner runs the catalog helper under the desktop UID. It links the fixed entries into `~/.local/share/applications/` and removes only matching links. An unrelated file at the same path is a conflict. No package manager runs during a user request. The launcher and the browser use the same fixed wrapper to start an app.
