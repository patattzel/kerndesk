# KernDesk

KernDesk is a web-native **Omarchy Linux desktop** (Arch Linux ARM + Hyprland
Wayland) built on the architectural foundation of [Kernbox](https://github.com/patattzel/kernbox),
powered by [Unkernel](https://github.com/pithings/unkernel) WebAssembly, with
native **Cloudron OIDC SSO**, per-account persistent disks, and Cloudron backups.

## Highlights

- **Complete Omarchy 4.5 Desktop in the Browser:** Signature-verified Arch Linux
  ARM EROFS image (584 pinned packages) with Hyprland 0.56, 24 built-in Omarchy
  themes, Tokyo Night wallpaper, Foot terminal, Fuzzel launcher, Neovim
  (`omarchy-nvim`), btop, Nautilus, Omarchy Chromium, LibreOffice, and
  Quickshell.
- **Dual Execution with Shared Cloudron Storage:**
  - `KERNDESK_EXECUTION=browser` (default): Runs Omarchy locally on the user's
    device via WebAssembly + WebGL2/WebGPU (`virgl` + `kwvk`) + WebAudio +
    WebCodecs VA-API, backed by a coherent 32 MiB LRU block cache over Cloudron's
    authenticated disk API.
  - `KERNDESK_EXECUTION=cloudron`: Runs one isolated SMP Unkernel worker per
    active user on Cloudron, streaming hash-deduplicated `deflate-raw` frames
    and low-latency input over WebSockets (`/ws/desktop/display`), with **warm
    session instant reconnect** across page reloads.
- **Fast Startup Pipeline:**
  - Parallel early-boot `seatd`, `udevd`, and user D-Bus in `init.sh`.
  - Pre-seeded TLS CA trust anchors, XDG directories, Wayland Chromium flags,
    and Omarchy shell defaults in the read-only image.
  - Persistent per-user `fontconfig` cache (built once for core fonts on first
    boot, reused across restarts) and persistent server file descriptors.
- **Kernbox-Grade Security & Networking:**
  - In-process SSRF-safe **Wisp v1 TCP/UDP relay** (`/ws/desktop/wisp` for
    browser mode, internal loopback for hosted mode) blocking RFC1918, loopback,
    link-local/metadata, NAT64, 6to4, and Cloudron-internal IP ranges.
  - Cloudron OIDC (PKCE + Nonce + RS256 JWKS verification) with `__Host-`
    HttpOnly cookies and SHA-256 `[iss, sub]` disk isolation.
  - Live `fsfreeze` Cloudron backup and offline restore hooks.
- **Omarchy-Style Web UX:**
  - Full-viewport Tokyo Night Waybar-inspired top bar with quick-launch app dock
    (Apps, Foot, Files, Browser, Neovim, btop), live 24-theme switcher,
    auto-detected keyboard layouts (`US`, `CH (DE)`, `CH (FR)`, `DE`, `FR`, `UK`),
    bidirectional Wayland clipboard (`wl-clipboard` + native Safari/Chrome
    `Cmd+V`), dynamic display resize (`1024×640` up to `1920×1080` or `Fit
    Window`), WebAudio mute/unmute, fullscreen, and docked guest terminal.

## Run locally

Use Node.js 24+ and an up-to-date Chromium or Edge browser with WebAssembly JSPI,
WebGL2, and Web Locks. Access the app over `localhost` or HTTPS.

```sh
npm ci
npm run fetch:distro
npm run build
KERNDESK_LOCAL=1 npm start
```

Open <http://localhost:3000>, choose a **Desktop** profile, and select **Start
desktop** (or **Launch Omarchy**). Click the display to send keys to Linux;
press **Ctrl+Esc** to return focus to the browser controls.

## Build the Omarchy Image

Build the signed Arch Linux ARM + Omarchy 4.5 EROFS image (requires Docker and
several gigabytes for build storage and package caches):

```sh
docker build --target omarchy-image --output type=local,dest=public/distros .
npm run build
KERNDESK_LOCAL=1 npm start
```

On Debian 13 or compatible Linux, install `ca-certificates`, `curl`,
`desktop-file-utils`, `erofs-utils` (1.8.6+), `fakeroot`, `gnupg`,
`libglib2.0-bin`, `pacman-package-manager`, `shared-mime-info`, `systemd`,
`webp`, `xz-utils`, and `zstd`, then run `npm run build:omarchy`.

## Cloudron Deployment

### Install as a Cloudron Community App (Cloudron 10+, Recommended)

KernDesk is published as a Cloudron Community App via `CloudronVersions.json`
and GitHub Container Registry (`ghcr.io/patattzel/kerndesk`).

1. In your Cloudron Dashboard, open **App Store → Add custom app / Community app**.
2. Enter the version catalog URL:

```text
https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
```

3. Cloudron fetches the latest published version and notifies you automatically
   when new releases are published.

Or install via the Cloudron CLI:

```sh
cloudron install --versions-url https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
```

### Direct Image Install (Fallback)

```sh
cloudron install --location kerndesk.example.com --image ghcr.io/patattzel/kerndesk:latest
```

To build the full Omarchy Cloudron image (`--target with-omarchy`) yourself:

```sh
docker build --target with-omarchy -t ghcr.io/<owner>/kerndesk:<version> .
cloudron install --location kerndesk.example.com --image ghcr.io/<owner>/kerndesk:<version>
```

### Publishing a Release

Releases are built and published automatically by
[`.github/workflows/release.yml`](.github/workflows/release.yml):

1. Bump `"version"` in `package.json` and `CloudronManifest.json`, and add a
   matching `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md`.
2. Run `npm run cloudron:verify` locally, commit to `main`, and push the tag
   `git tag vX.Y.Z && git push origin vX.Y.Z` (or trigger **Release Cloudron
   Community App** via `workflow_dispatch`).
3. The workflow validates metadata and tests, builds and smoke-tests the
   `--target with-omarchy` container, pushes `ghcr.io/patattzel/kerndesk:<version>`
   and `:latest`, updates `CloudronVersions.json` on `main` with the immutable
   `sha256` digest, and creates the GitHub Release `vX.Y.Z`.
4. After the very first package push, ensure `ghcr.io/patattzel/kerndesk` is
   set to **Public** under GitHub Packages settings so Cloudron servers can pull
   it without credentials.

### Configuration

Configure via `cloudron env set` or `/app/data/env.sh` (created automatically on
first boot on Cloudron):

| Variable | Default | Description |
| --- | --- | --- |
| `KERNDESK_EXECUTION` | `browser` | `browser` (client WebGL2/WebGPU) or `cloudron` (hosted Cloudron worker with WS streaming) |
| `KERNDESK_HOST_SLOTS` | `1` | Maximum concurrent hosted VMs (`1–16`) |
| `KERNDESK_HOST_MEMORY_MIB` | `1280` | Guest RAM per hosted VM (`768–4096` MiB) |
| `KERNDESK_HOST_CPUS` | `2` | SMP vCPUs per hosted VM (`1–8`) |
| `KERNDESK_IDLE_TIMEOUT_MS` | `600000` | Warm hosted session idle timeout before shutdown (ms; default 10 min) |
| `KERNDESK_ALLOW_PRIVATE_NETWORK` | `0` | Allow guest Wisp access to private/RFC1918 IPs (keep `0` on multi-user servers!) |

## Verify

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run test:browser
```

Run the full Omarchy browser & cross-mode hosted WebSocket suite with the built
image:

```sh
KERNDESK_TEST_OMARCHY=1 npm run test:browser -- omarchy.spec.ts managed-omarchy.spec.ts
```

- [Architecture](docs/architecture.md)
- [Compatibility results and reproduction](docs/compatibility.md)
- [Roadmap](ROADMAP.md)
- [Third-party notices and corresponding sources](THIRD-PARTY.md)
