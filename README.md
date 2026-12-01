# KernDesk

KernDesk runs an ARM64 Linux desktop with Unkernel and WebAssembly. A Cloudron
administrator chooses where Omarchy executes. Both modes use Cloudron OIDC and
store the entire writable guest disk on Cloudron.

## Run locally

Use Node.js 24+ and an up-to-date Chromium or Edge browser with WebAssembly JSPI,
WebGL2 and Web Locks. Access the app over localhost or HTTPS.

```sh
npm ci
npm run fetch:distro
npm run build
KERNDESK_LOCAL=1 npm start
```

Open <http://localhost:3000>, choose a **Desktop** profile, and select **Start
desktop**. The Debian profiles install desktop packages on first boot, which
can take several minutes. **Terminal** opens a guest shell and the startup log.
**Check graphics** reports DRM and EGL, plus Xorg acceleration or Wayland
outputs and input devices for the selected profile. Click the display to send
keys to Linux. Press **Ctrl+Esc** to return focus to the browser controls.

Without a configured server data directory, each local profile has its own ext4 disk in OPFS or IndexedDB. Its files
are tied to your browser profile, app origin and sign-in identity. Select **Shut down** before closing the tab
so Linux can flush writes. Use a single tab per desktop. Browser storage
eviction, site data deletion and changing app origins can make the disk
unavailable.

For frontend development, run `npm run dev` after fetching the distro. The Vite
server offers a local profile and binds to loopback by default.

## Omarchy on Arch Linux ARM

Build the optional image and choose **Omarchy (experimental)** in KernDesk.
Docker builds the image from the pinned, signature-verified Arch Linux ARM and
Omarchy packages. Allow several gigabytes for build storage and package caches.

```sh
docker build --target omarchy-image --output type=local,dest=public/distros .
npm run build
KERNDESK_LOCAL=1 npm start
```

On Debian 13 or compatible Linux, install `curl`, `desktop-file-utils`,
`erofs-utils` (1.8.6+), `fakeroot`, `gnupg`, `libglib2.0-bin`,
`pacman-package-manager`, `shared-mime-info`, `systemd`, `webp`, `xz-utils` and
`zstd`, then run `npm run build:omarchy`.

The expanded image includes the official Omarchy packages, Tokyo Night,
Nautilus, Omarchy Chromium, LibreOffice, Neovim and its Omarchy configuration,
Foot and other desktop utilities. **Super+Space** opens the Fuzzel app menu.
The image also defines launch shortcuts for Files (**Super+Shift+F**),
Chromium (**Super+Shift+B**) and Neovim (**Super+Shift+N**). Nautilus starts
but its window is still unavailable in the tested browser session.
Quickshell's menu and widgets, web access from guest applications, hardware
provisioning and online package updates remain work in progress.
[Compatibility](docs/compatibility.md#arch-linux-arm-and-omarchy)

## Cloudron

Build the Omarchy image for a source-based install on Cloudron 10 or later.
Make this image available to your Cloudron using your usual registry, then
install it via the Cloudron CLI with this repository's manifest.

```sh
docker build --target with-omarchy -t ghcr.io/<owner>/kerndesk:<version> .
cloudron install --location kerndesk.example.com --image ghcr.io/<owner>/kerndesk:<version>
```

| Setting | Execution | Storage |
| --- | --- | --- |
| `KERNDESK_EXECUTION=browser` (default) | Uses the device that opens KernDesk and its WebGL2 renderer | Cloudron |
| `KERNDESK_EXECUTION=cloudron` | Runs one isolated Unkernel worker per active user on Cloudron. Mesa uses the Cloudron CPU via 2D VirtIO-KMS | Cloudron |

Switch execution mode after closing the active desktops. The same Cloudron
account opens the same 4 GiB sparse ext4 guest disk in either mode.

```sh
cloudron env set --app kerndesk.example.com KERNDESK_EXECUTION=cloudron
```

Hosted mode defaults to one concurrent VM. Set `KERNDESK_HOST_SLOTS` to
allow more and allocate enough app memory for each VM.
`KERNDESK_HOST_MEMORY_MIB` defaults to 1024. Each account can open one active
session from one device. A disconnected session is reclaimed after its lease
expires.

The manifest's backup hook checkpoints managed disks and its restore hook
restores them. Data from the earlier browser-local prototype stays in that
browser profile. An automatic import is outside this release.
[Architecture](docs/architecture.md)
[Cloudron CLI](https://docs.cloudron.io/packaging/cli/#environment-variables)

For local development with server storage, set
`KERNDESK_LOCAL=1 KERNDESK_DATA_DIR=./data` and either execution mode when
starting the production build. Use a single KernDesk process per data
directory. Local mode is for loopback development.

## Verify

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run test:browser
```

The Chromium tests boot each desktop from a fresh disk, exercise its GPU
display and input, and check that guest files survive shutdown and reload.
Run the Omarchy test with the built image and
`KERNDESK_TEST_OMARCHY=1 npm run test:browser -- omarchy.spec.ts managed-omarchy.spec.ts`.

- [Compatibility results and reproduction](docs/compatibility.md)
- [Roadmap](ROADMAP.md)
- [Third-party notices and corresponding sources](THIRD-PARTY.md)
