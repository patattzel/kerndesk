# Architecture

## Execution modes

```mermaid
flowchart LR
  Browser["Browser · Vite UI"] -->|"Cloudron OIDC session"| Node["Cloudron · Node.js"]
  Browser <-->|"WebGL2 frames, local input and PTY"| Local["Browser · Unkernel"]
  Local <-->|"Authenticated block I/O"| Node
  Browser <-->|"Compressed frames and input"| Node
  Node <-->|"Shared display and evdev"| Hosted["Cloudron worker · Unkernel"]
  Node --> Disks["Per-account ext4 disks"]
  Hosted --> Disks
  Disks -->|"Cloudron backup hook"| Backup["Cloudron backup site"]
```

The Cloudron app selects a deployment-wide execution mode. The browser mode
runs Unkernel on the client and connects its writable disk to authenticated
HTTP block I/O. The SDK's worker protocol currently accepts fixed disk specs,
so managed browser sessions attach the custom device to an inline kernel.
This profile uses one guest CPU. Browser-local Debian and Omarchy development
profiles continue to use the SDK worker, Web Locks and OPFS or IndexedDB.

Cloudron mode uses one worker per hosted session. Both modes boot the same
ARM64 image and give the guest VirtIO-GPU. Browser mode uses WebGL2 and can
expose Vulkan via WebGPU. Cloudron mode uses 2D KMS with Mesa llvmpipe and
serves bounded deflate-compressed scanout frames. The HTTP API accepts
validated keyboard and pointer events. The host has neither a guest command
API nor a general guest network relay.

### Omarchy guest

The read-only EROFS image combines pinned Arch Linux ARM and Omarchy packages.
The builder verifies archive hashes and Pacman signatures. A browser-oriented
init starts udev, seatd and D-Bus without physical hardware provisioning.
Hyprland loads Omarchy's configuration. Swaybg presents the default Tokyo
Night wallpaper or a selected PNG or JPEG, Fuzzel lists installed desktop
apps, and Foot provides the terminal.
Quickshell starts as an experimental client in browser mode. Hosted sessions
use Swaybg and Fuzzel while software compositing is in use.

## Kernbox reuse

Kernbox's browser VM manager and desktop view provided the reference for
Unkernel worker startup, the persistent data disk, shared-memory input and
cross-origin isolation. KernDesk carries over the DOM-to-evdev key and button
mapping with its MIT notice. The display now takes VirtIO-GPU scanout frames
from Unkernel's browser renderer. Kernbox's OIDC addon and per-user storage
layout informed the Cloudron service and backup design.
[Kernbox revision reviewed](https://github.com/patattzel/kernbox/tree/5f04c14864b2fbd3a06836f68c0b7adf6a6b20d0)

## Cloudron identity and storage

Cloudron's OIDC addon supplies a verified issuer and subject. KernDesk hashes
that pair to derive the account directory. Signed, expiring HttpOnly cookies
carry identity. Desktop resources require the account cookie and a matching
temporary lease. State-changing routes also require the app origin.

Each account owns one 4 GiB sparse ext4 disk under
`/var/lib/kerndesk/accounts/<identity>/`. One lease owns the disk across
browsers. A single Node process serializes operations for each account.
Browser guests send bounded sector reads, writes, and explicit durable
flushes in order. Hosted guests attach the same disk directly. Mode changes
require a restart and should follow clean session shutdowns.
The OIDC issuer and subject must remain stable for a restored account to find
its original disk.

## Backup and restore

Cloudron mounts the live disks as a persistent directory. A backup hook asks
the app to copy sparse disks into `/app/data/kerndesk-backup` over a private
Unix socket. Writes from browser guests pause for the duration of their
disk copy. This captures committed disk blocks with ext4 crash-recovery
semantics. Hosted guests freeze the ext4 backing filesystem during their
copy and thaw in a cleanup step. The hook publishes the staged checkpoint
after all accounts have been copied.

The Cloudron restore hook validates the backup layout, stages the restored
disks and replaces the accounts directory while the app is offline.
Cloudron controls backup storage, encryption and retention. Browser-local
development disks remain on the device that created them.
[Cloudron manifest backup and restore hooks](https://docs.cloudron.io/packaging/manifest/#backupcommand)

A Community App release needs a successfully tested image, publicly
resolvable distribution metadata and a `CloudronVersions.json` entry
pointing at the image digest. After testing and publishing the image, generate
the initial community index from the immutable image and Git commit.

```sh
npm run --silent cloudron:versions -- "$IMAGE_WITH_DIGEST" "$SOURCE_COMMIT" > CloudronVersions.json
```

Later releases append entries to the existing index. The checked-in manifest
also supports source-based custom builds.
