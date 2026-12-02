# KernDesk

**Native 60 FPS Arch Linux + Omarchy 4.6 multi-user desktops on Cloudron**, powered by **Selkies 2.2** (`pixelflux` headless Wayland + WebCodecs over HTTPS WebSockets), **Cloudron OIDC SSO**, kernel-enforced per-user Linux isolation, and **100% native Cloudron backups**.

## Why Native Omarchy 4.6 + Selkies?

Earlier `0.1.x` releases ran ARM64 Linux inside WebAssembly CPU emulation in the browser. While portable, emulating desktop GUI apps in WASM is inherently sluggish—especially in Safari.

Starting with **`v0.2.0`**, KernDesk runs **native x86_64 Arch Linux + Omarchy 4.6 (`rc` channel)** directly on your Cloudron server and streams the Wayland desktop at **60 FPS** over standard HTTPS WebSockets via **Selkies 2.2**:

- **Feels like a native website:** Hardware-decoded WebCodecs H.264/VP9, damage-aware paint-over to crisp lossless text (`CRF 12`), **0 ms browser CSS cursors**, dynamic HiDPI window resize, two-way clipboard, Opus audio, and `0 bytes/s` bandwidth when idle.
- **Works everywhere:** Safari (macOS & iPadOS), Chrome, Edge, and Firefox—pure HTTPS WebSockets through Cloudron's reverse proxy, no UDP/TURN ports required.
- **Real Omarchy 4.6 (`rc`):** Ships official `omarchy` and `omarchy-settings` packages, **Folio** file manager, **Omaview**, **Omawrite**, **Omacalc**, **Foot**, **Fuzzel**, **Neovim**, **btop**, **lazygit**, Wayland-native **Chromium**, **Hyprland**, **Quickshell**, **Waybar**, and **24+ live-switchable Omarchy themes**.
- **Two Wayland Compositors:**
  - **Omarchy 4.6 Studio (`labwc` + `pixman`, default on CPU-only VPSes):** Ultra-low CPU usage, effortless 60 FPS on any Cloudron VPS, Omarchy top bar & launcher, crisp window Close/Maximize/Minimize buttons, and full Omarchy keyboard shortcuts.
  - **Omarchy 4.6 Tiling (`Hyprland` + `Quickshell`):** Full Omarchy 4.6 Hyprland tiling experience (auto-selected when `/dev/dri/renderD*` GPU is attached, or selectable anytime from the top bar with automatic fallback to `labwc`).
- **True Multi-User Isolation:** Every Cloudron OIDC identity (`sha256([iss, sub])`) gets its own pre-allocated Linux account (`omabox000`–`omabox255`, UID/GID `2000`–`2255`), a `chmod 700` home directory, private `XDG_RUNTIME_DIR`, private D-Bus & PulseAudio, `--no-new-privs` via `setpriv` (no `sudo`), and a kernel-DAC-isolated Selkies Unix socket (`02750 <uid>:cloudron`).
- **100% Native Cloudron Backups:** All user homes live in `/app/data/users/` alongside `/app/data/users.json`. Cloudron backs up and restores everything natively—no disk images or custom backup hooks needed.
- **Automatic Idle Reaping:** Sessions stay warm across page reloads for instant `<200ms` reconnects and automatically shut down after `20` minutes of inactivity (configurable) to reclaim 100% RAM/CPU.

## Install on Cloudron (Cloudron 10+ Community App)

1. Open your Cloudron Dashboard → **App Store** → **Add custom app / Community app**.
2. Paste the version catalog URL:
   ```text
   https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
   ```
3. Or install via the Cloudron CLI:
   ```sh
   cloudron install --versions-url https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
   ```

## Configuration (`/app/data/config.env`)

Optional defaults can be customized via Cloudron File Manager in `/app/data/config.env` (or via `cloudron env set`):

| Variable | Default | Description |
| --- | --- | --- |
| `KERNDESK_COMPOSITOR` | `auto` | `auto` (Hyprland with GPU, `labwc` on CPU VPS), `labwc`, or `hyprland` |
| `KERNDESK_DEFAULT_THEME` | `tokyo-night` | Initial Omarchy 4.6 theme for new users |
| `KERNDESK_IDLE_TIMEOUT_MINUTES` | `20` | Stop inactive user desktops after N minutes (`0` disables) |
| `KERNDESK_FRAMERATE` | `60` | Target Selkies frame rate (`15`–`120`) |
| `KERNDESK_VIDEO_CRF` | `22` | Video quality CRF (`10`–`40`; paint-over refines idle text to CRF 12) |

## Keyboard Shortcuts (Omarchy 4.6)

- `Super+Space` / `Alt+Space` — App Launcher (`fuzzel`)
- `Super+Return` — Terminal (`foot`)
- `Super+Shift+F` / `Super+E` — File Manager (`folio`)
- `Super+Shift+B` — Browser (`chromium`)
- `Super+Shift+N` — Neovim
- `Super+Shift+T` — System Monitor (`btop`)
- `Super+Q` / `Super+W` / `Alt+F4` — Close active window
- `Super+Left` / `Super+Right` / `Super+Up` — Tile left, right, or maximize
- `Super+1`..`4` — Switch workspaces

Tip: Click **Fullscreen** in the top bar to enable browser Keyboard Lock (`navigator.keyboard.lock`) so `Super`, `Alt+Tab`, and `Ctrl+W` pass directly into Omarchy.

## Local Development

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run cloudron:verify
```

To test the full container locally on a `--read-only` rootfs (just like Cloudron):

```sh
docker build -t kerndesk:local .
docker run --rm --read-only \
  --tmpfs /run:rw,exec,size=512m \
  --tmpfs /tmp:rw,nosuid,size=512m \
  -v "$(pwd)/.local-data:/app/data" \
  -e KERNDESK_LOCAL=1 \
  -p 127.0.0.1:3000:3000 \
  kerndesk:local
```

## Documentation & Licensing

- [Architecture](docs/architecture.md)
- [Compatibility & Benchmarks](docs/compatibility.md)
- [Third-Party Licenses](THIRD-PARTY.md)
- License: [MIT](LICENSE)
