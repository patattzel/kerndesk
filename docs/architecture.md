# Architecture

## Browser execution

```mermaid
flowchart LR
  Node["Cloudron · Node.js"] -->|"Wasm, JavaScript and read-only image ranges"| Browser
  Node -->|"OIDC session and Debian archive responses"| Browser
  Browser["Browser tab · Vite host UI"] <-->|"Frames, input and PTY"| Linux
  Browser -->|"WebGL2 · optional WebGPU"| BrowserGPU["Browser GPU APIs"]
  Linux["Browser worker · Unkernel and ARM64 userspace"] -->|"ext4 block writes"| Disk["OPFS or IndexedDB"]
```

Unkernel compiles Linux to WebAssembly and translates ARM64 user-space code
locally. Dedicated workers and cross-origin isolation provide shared
memory. The host page owns the GL and optional Vulkan bridges. VirtIO-GPU
exposes the DRM device to Mesa inside the guest. Xorg uses modesetting and
glamor. The page presents the GPU scanout on a canvas and sends input to
the guest's evdev devices. A separate vsock PTY drives the browser terminal.

`src/web/profiles.ts` defines two profiles that share a Debian image and
package route, plus the Omarchy profile with its own Arch Linux ARM image.
Each profile supplies a startup recipe, a graphics probe and a separate
persistent storage ID. `src/web/guest.ts` boots them through the same Unkernel
runtime. Another distro needs a compatible ARM64 root image and startup recipe.

The Hyprland guest starts a VT-less seatd session to open VirtIO-GPU's DRM
card. It populates the guest udev input database before launching the
compositor so libinput can discover Unkernel's keyboard, mouse and tablet.
Foot supplies a Wayland terminal inside the guest, while the browser canvas
presents the compositor's scanout.

The Debian image is read-only EROFS and fetched via HTTP ranges. Its SHA-256
and Unkernel version are pinned together. Debian's package manager verifies
signed Release metadata and package hashes. The browser maps one guest-only
HTTP hostname to the same-origin server. Node forwards only GET and HEAD
under Debian's `dists/` and `pool/` paths to the fixed HTTPS archive.
There is no general guest egress relay.

### Omarchy guest image

`scripts/build-omarchy.sh` assembles an EROFS `kwroot` image from the pinned
ARM64 package lock. The builder checks SHA-256 for every archive and has
Pacman verify each detached signature against the pinned signing keys.
It skips the Arch installation hooks and prepares users and schemas on the
build host. Unkernel's read-only base opens the image over HTTP ranges and
mounts the separate writable ext4 overlay.

The guest init starts Unkernel's console and exec transport along with
D-Bus. The desktop launcher sets up seatd and udev, then starts the packaged
Hyprland configuration, Quickshell and Foot. The session uses a D-Bus session
bus and launches the shell directly. Browser shutdown asks guest init to
stop its processes and invoke Unkernel's ext4 flush. Package updates and
physical-host provisioning are follow-up work.

## Kernbox reuse

Kernbox's browser VM manager and desktop view provided the reference for
Unkernel worker startup, the persistent data disk, shared-memory input and
cross-origin isolation. KernDesk carries over the DOM-to-evdev key and button
mapping with its MIT notice. The display now takes VirtIO-GPU scanout frames
from Unkernel's browser renderer. Kernbox's OIDC addon and per-user storage
layout informed the Cloudron service and backup design.
[Kernbox revision reviewed](https://github.com/patattzel/kernbox/tree/5f04c14864b2fbd3a06836f68c0b7adf6a6b20d0)

## Browser disks and identity

The storage key combines the desktop profile and a stable identity derived
from the verified OIDC issuer and subject. Local development uses a separate profile.
KernDesk acquires a per-disk Web Lock before booting and holds it until the
kernel exits. It selects OPFS where available and records guest writes in
IndexedDB on browsers without OPFS. Existing disks keep their backend when
detectable. If Unkernel returns a nonpersistent disk, startup fails visibly.

OPFS and IndexedDB are origin-wide browser storage. Per-account disk names
route ordinary app use to the right disk. Treat a shared browser profile
as shared storage and use separate browser profiles for mutually untrusted
users. Cloudron account access does not transfer or erase any device's disk.

Production uses Cloudron's OIDC addon with PKCE, nonce, state and verification
of the signed ID token. Signed, expiring HttpOnly cookies carry the session.
Distro and package endpoints require a session. The static app shell and
health endpoint can be served ahead of login. The Node service has no VM
engine, guest processes or guest framebuffer endpoint.

## Server backups design

Cloudron can back up data under `/app/data`. In 0.1 guest disks are
browser-local, so the Node service holds no guest data for Cloudron to back up.
The planned transfer is explicitly initiated by the user and is independent
of the running desktop's frame, input and terminal transports.

1. After a clean shutdown, acquire the same Web Lock and open the saved disk
   from a dedicated export worker. Export Unkernel's sparse disk format,
   compress it, and attach a manifest with the distro image digest, disk
   format and size, uncompressed and compressed sizes, and SHA-256.
2. Upload over HTTPS with an authenticated, same-origin request. Derive the
   account directory from the verified session. Enforce compressed size,
   per-user stored bytes, retention and concurrency limits before accepting
   data. Use random temporary filenames, count bytes and compute the digest
   while streaming. Atomically publish immutable objects and their manifest
   under `/app/data/users/<derived-id>/snapshots/` after validation. Exclude
   incomplete uploads from listings and clean them up after interruption.
3. Restore in the browser after verifying the digest, bounds and compatible
   base image. Authenticate download requests and enforce account ownership.
   Import into a fresh disk under its Web Lock and switch to it only after
   success. Retain the previous disk until the user confirms recovery.
4. Treat uploaded snapshots as opaque user data on the server. Avoid mounting
   or expanding them there. Cloudron's backup encryption and retention apply
   to server copies. Document the desktop data included in uploads and
   exercise a restore onto a new Cloudron instance before release.

A Community App release needs a successfully tested image, publicly
resolvable distribution metadata and a `CloudronVersions.json` entry
pointing at the image digest. After testing and publishing the image, generate
the initial community index from the immutable image and Git commit.

```sh
npm run --silent cloudron:versions -- "$IMAGE_WITH_DIGEST" "$SOURCE_COMMIT" > CloudronVersions.json
```

Later releases append entries to the existing index. The checked-in manifest
also supports source-based custom builds.
