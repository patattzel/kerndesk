# Architecture

## Execution modes

```mermaid
flowchart LR
  Browser["Browser · Omarchy Web UI"] -->|"Sliding Cloudron OIDC Cookie"| Node["Cloudron · Node.js 24"]
  Browser <-->|"WebGL2, WebAudio, Local Input, Drag & Drop"| Local["Browser SMP Worker · Unkernel"]
  Local <-->|"Lease-Scoped HttpDisk Range + Atomic Staged Sync"| Node
  Local <-->|"WS /ws/desktop/wisp"| Wisp["SafeWispServer · SSRF-Safe Backpressured TCP/UDP"]
  Browser <-->|"WS /ws/desktop/display (64x64 FNV-1a Dirty Tiles + JSON)"| Node
  Node <-->|"Shared Display, Evdev & Bounded Control Queue"| Hosted["Cloudron Worker · Unkernel SMP"]
  Hosted <-->|"Internal Loopback Wisp"| Wisp
  Node --> Disks["Per-Account 4 GiB Sparse ext4 Disks"]
  Hosted --> Disks
  Disks -->|"fsfreeze + Cloudron Backup Hook"| Backup["Cloudron Backup Site"]
```

The Cloudron app selects a deployment-wide execution mode:

- **Browser mode (`KERNDESK_EXECUTION=browser`, recommended):** Runs Unkernel on
  the client inside a multi-core SMP Web Worker (`2–4` vCPUs, 1536 MiB RAM with
  `[1024, 768]` fallback) with WebGL2 (`virgl`), opt-in WebGPU Vulkan (`?vk=1`),
  WebCodecs VA-API (`kwva`), and WebAudio (`kwsnd`). Its writable disk uses
  Unkernel's lease-scoped `HttpDisk` (`GET /api/desktop/disk-image?lease=...`,
  256 KiB Range chunks + 4 MiB read-ahead) backed by a local IndexedDB CoW
  overlay. [`CloudOverlaySyncer`](../src/web/cloud-desktop.ts) hashes each 4 KiB
  overlay block (64-bit FNV-1a), quiesces `/data` briefly with `fsfreeze` on
  live checkpoints, and uploads **only newly modified blocks** through a
  server-side disk-backed staging transaction (`POST /sync/begin` →
  `PUT /sync/:id` → `POST /sync/:id/commit`), applied under a single per-account
  lock so Cloudron backups never see a half-synced disk. Guest internet traffic
  routes through `/ws/desktop/wisp` to `SafeWispServer`.
- **Cloudron hosted mode (`KERNDESK_EXECUTION=cloudron`):** Runs one SMP
  Unkernel worker per active user on Cloudron with 2D VirtIO-KMS (`llvmpipe`),
  internal SSRF-safe Wisp internet, and low-latency WebSocket streaming
  (`/ws/desktop/display`) using **64×64 pixel FNV-1a dirty-tile hashing**
  (`0 bytes/s` when idle, compact `0x03` tile-delta `deflate-raw` frames during
  active input, full `0x01` frames on resize or >60% screen change, with
  automatic HTTP fallback if a proxy blocks WebSockets) and a bounded guest
  control queue. Disconnected sessions remain warm until
  `KERNDESK_IDLE_TIMEOUT_MS` expires so reloading reconnects instantly.

### Omarchy guest & fast startup

The read-only EROFS image combines 584 pinned, signature-verified Arch Linux ARM
and Omarchy 4.5 packages (Cloudron `with-omarchy` builds exclude unused
`debian.erofs`). To keep startup fast:

1. `prepare-image.sh` pre-seeds verified TLS CA trust anchors, XDG directories,
   GTK icon theme caches (`gtk-update-icon-cache`), Wayland Chromium flags
   (`/home/user/.config/chromium-flags.conf`), Omarchy shell defaults, and the
   decoded Tokyo Night wallpaper at image build time.
2. `init.sh` starts `seatd`, `systemd-udevd` (with input trigger), and the
   user's session D-Bus in parallel during early boot.
3. `desktop.sh` reuses the pre-started services, launches Hyprland + Swaybg +
   Foot with 100 ms readiness polling, starts `quickshell` asynchronously in
   browser mode (disable with `KERNDESK_ENABLE_QUICKSHELL=0`), and warms the
   persistent per-user `fontconfig` cache once in the background after the
   desktop is interactive.
4. Guest helpers (`/usr/local/bin/kerndesk-*`) provide live switching across all
   24 installed Omarchy themes (decoding `.webp` wallpapers on demand),
   wallpaper cycling, and tuned Wayland app launchers for Nautilus, Chromium,
   and LibreOffice.

## Kernbox reuse

KernDesk builds independently on proven patterns from
[Kernbox](https://github.com/patattzel/kernbox/tree/5f04c14864b2fbd3a06836f68c0b7adf6a6b20d0)
(MIT license preserved in [LICENSE](../LICENSE)):

- DOM-to-Linux evdev mapping and automatic keyboard layout detection
  (`src/web/desktop-keys.ts`) adapted for live Hyprland `kb_layout`/`kb_variant`
  switching.
- In-process SSRF-safe Wisp v1 TCP/UDP relay (`src/server/safe-wisp.ts`)
  extended with bidirectional TCP/WebSocket backpressure, peer-connected UDP
  sockets, SMTP port 25 blocking, and loopback, RFC1918, metadata, NAT64, 6to4,
  Teredo, documentation, and Cloudron-internal IP filtering.
- Binary WebSocket framebuffer streaming (`src/server/desktop-ws.ts`) extended
  with 64×64 FNV-1a dirty-tile delta frames (`0x03`) and bounded control queues.
- Cloudron OIDC multi-user isolation, `env.sh`, and Node V8 compile cache
  (`scripts/cloudron-start.sh`).

## Cloudron identity, storage, and backup

Cloudron's OIDC addon supplies a verified issuer and subject. KernDesk hashes
`[iss, sub]` with SHA-256 to derive `/var/lib/kerndesk/accounts/<identity>/`.
Signed, sliding-renewal `__Host-` HttpOnly cookies carry identity (8 h lifetime,
automatically renewed on heartbeats when <4 h remain). All state-changing HTTP
requests and WebSocket upgrades enforce strict `Origin` validation.

Each account owns one 4 GiB sparse `omarchy.ext4` disk with a single-writer
lease enforced on reads, writes, staged syncs, and hosted display streams.
Cloudron's `backupCommand` calls the running server over a private Unix socket
(`/var/lib/kerndesk/backup.sock`) to acquire each account lock, flush browser
disk handles or `fsfreeze` hosted ext4 disks, and copy sparse checkpoints to
`/app/data/kerndesk-backup`. The `restoreCommand` validates and swaps disks
atomically while offline.

To update and verify the `CloudronVersions.json` community app catalog once an
immutable image digest is published (automated by
`.github/workflows/release.yml` on `v*.*.*` tags):

```sh
npm run cloudron:versions -- "$IMAGE_WITH_DIGEST" "$SOURCE_COMMIT" --write CloudronVersions.json
npm run cloudron:verify
```
