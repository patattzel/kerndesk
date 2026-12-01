# Architecture

## Execution modes

```mermaid
flowchart LR
  Browser["Browser · Omarchy Web UI"] -->|"Cloudron OIDC Cookie"| Node["Cloudron · Node.js 24"]
  Browser <-->|"WebGL2/WebGPU, WebAudio, Local Input"| Local["Browser · Unkernel"]
  Local <-->|"Coherent 32 MiB LRU CloudDisk"| Node
  Local <-->|"WS /ws/desktop/wisp"| Wisp["SafeWispServer · SSRF-Safe TCP/UDP"]
  Browser <-->|"WS /ws/desktop/display (deflate-raw + JSON)"| Node
  Node <-->|"Shared Display, Evdev & Hyprland IPC"| Hosted["Cloudron Worker · Unkernel SMP"]
  Hosted <-->|"Internal Loopback Wisp"| Wisp
  Node --> Disks["Per-Account 4 GiB Sparse ext4 Disks"]
  Hosted --> Disks
  Disks -->|"fsfreeze + Cloudron Backup Hook"| Backup["Cloudron Backup Site"]
```

The Cloudron app selects a deployment-wide execution mode:

- **Browser mode (`KERNDESK_EXECUTION=browser`):** Runs Unkernel on the client
  with WebGL2 (`virgl`), optional WebGPU Vulkan (`kwvk`), WebCodecs VA-API
  (`kwva`), and WebAudio (`kwsnd`). Its writable disk (`CloudDisk`) uses a
  coherent 32 MiB 4 KiB-page LRU read/write-through cache backed by a persistent
  server `FileHandle` over authenticated block I/O. Guest internet traffic
  routes through `/ws/desktop/wisp` to `SafeWispServer`.
- **Cloudron hosted mode (`KERNDESK_EXECUTION=cloudron`):** Runs one SMP
  Unkernel worker per active user on Cloudron with 2D VirtIO-KMS (`llvmpipe`),
  internal SSRF-safe Wisp internet, and low-latency WebSocket streaming
  (`/ws/desktop/display`) using FNV-1a sampled frame hashing (`0 bytes/s` when
  idle) and `deflate-raw` compression (with automatic HTTP fallback if a proxy
  blocks WebSockets). Disconnected sessions remain warm until
  `KERNDESK_IDLE_TIMEOUT_MS` expires so reloading reconnects instantly.

### Omarchy guest & fast startup

The read-only EROFS image combines 584 pinned, signature-verified Arch Linux ARM
and Omarchy 4.5 packages. To keep startup fast:

1. `prepare-image.sh` pre-seeds verified TLS CA trust anchors, XDG directories,
   Wayland Chromium flags (`/home/user/.config/chromium-flags.conf`), Omarchy
   shell defaults, and the decoded Tokyo Night wallpaper at image build time.
2. `init.sh` starts `seatd`, `systemd-udevd` (with input trigger), and the
   user's session D-Bus in parallel during early boot.
3. `desktop.sh` reuses the pre-started services, builds a persistent core
   `fontconfig` cache once on `omarchy.ext4` (caching Noto fonts lazily in the
   background), and launches Hyprland + Swaybg + Foot with 100 ms readiness
   polling.
4. Guest helpers (`/usr/local/bin/kerndesk-*`) provide live switching across all
   24 installed Omarchy themes (decoding `.webp` wallpapers on demand),
   wallpaper cycling, and tuned Wayland app launchers for Nautilus, Chromium,
   and LibreOffice.

## Kernbox reuse

KernDesk builds independently on proven patterns from
[Kernbox](https://github.com/patattzel/kernbox/tree/5f04c14864b2fbd3a06836f68c0b7adf6a6b20d0)
(MIT license preserved in [LICENSE](LICENSE)):

- DOM-to-Linux evdev mapping and automatic keyboard layout detection
  (`src/web/desktop-keys.ts`) adapted for live Hyprland `kb_layout`/`kb_variant`
  switching.
- In-process SSRF-safe Wisp v1 TCP/UDP relay (`src/server/safe-wisp.ts`)
  blocking loopback, RFC1918, metadata, NAT64, 6to4, and Cloudron-internal IP
  ranges.
- Binary WebSocket framebuffer streaming with sampled frame hashing and
  `deflate-raw` compression (`src/server/desktop-ws.ts`).
- Cloudron OIDC multi-user isolation, `env.sh`, and Node V8 compile cache
  (`scripts/cloudron-start.sh`).

## Cloudron identity, storage, and backup

Cloudron's OIDC addon supplies a verified issuer and subject. KernDesk hashes
`[iss, sub]` with SHA-256 to derive `/var/lib/kerndesk/accounts/<identity>/`.
Signed, expiring `__Host-` HttpOnly cookies carry identity. All state-changing
HTTP requests and WebSocket upgrades enforce strict `Origin` validation.

Each account owns one 4 GiB sparse `omarchy.ext4` disk with a single-writer
lease. Cloudron's `backupCommand` calls the running server over a private Unix
socket (`/var/lib/kerndesk/backup.sock`) to flush browser disk handles or
`fsfreeze` hosted ext4 disks while copying sparse checkpoints to
`/app/data/kerndesk-backup`. The `restoreCommand` validates and swaps disks
atomically while offline.

To update and verify the `CloudronVersions.json` community app catalog once an
immutable image digest is published (automated by
`.github/workflows/release.yml` on `v*.*.*` tags):

```sh
npm run cloudron:versions -- "$IMAGE_WITH_DIGEST" "$SOURCE_COMMIT" --write CloudronVersions.json
npm run cloudron:verify
```
