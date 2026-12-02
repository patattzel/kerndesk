# Compatibility results

Tested on 2026-11-30 with Unkernel `0.3.0-261130-3ef745b`, its Debian 13.7
ARM64 image, Chromium 156 and ANGLE SwiftShader in the cloud runner.
SwiftShader implements the browser GPU APIs on the CPU. Hardware GPU
performance remains unmeasured.

| Layer | Evidence |
| --- | --- |
| Browser kernel | Debian booted in a cross-origin-isolated worker and reported `aarch64`. |
| DRM | The guest exposed `/dev/dri/card0` and `/dev/dri/renderD128`. |
| Mesa and EGL | Mesa 25.0.7 initialized the GBM EGL platform. Its vendor was Mesa Project and its compatibility and GLES renderer strings were virgl. |
| Xorg and Openbox | Xorg logged `modeset(0): glamor X acceleration enabled on virgl`. The browser displayed the guest's GPU scanout with an XTerm window. GLX reported virgl, OpenGL 2.1 and OpenGL ES 3.0. |
| WebGPU | `vulkaninfo --summary` returned `deviceName = kwvk (WebGPU)` and `driverInfo = unkernel Vulkan on WebGPU`. The SDK's default canvas probe reset SwiftShader in this runner. KernDesk supplies a WebGPU device to the SDK for this KMS path. |
| Browser storage | A file created by typing into the guest XTerm was present after clean shutdown, reload and restart with OPFS. Disabling OPFS in Chromium selected IndexedDB and also preserved a guest file across reload. |
| Wayland | Weston 14.0.2 started with its X11 backend and GL renderer. The guest Wayland client enumerated `wl_compositor`, `wl_output` and `xdg_wm_base`. Direct DRM initially failed on the absent VT, then enabled `Virtual-1` and produced 1024×640 scanout frames with virgl after disabling seatd VT binding. |
| Hyprland | Debian trixie-backports installed ARM64 Hyprland 0.55.2. The nested launch reached Aquamarine, then exited because Hyprland requested `wl_compositor` v6 and Weston 14 advertised v5. The separate direct DRM launch produced over 600 1024×640 scanout frames during an 18-second probe. |
| Cloudron | The container built and served HTTP health and byte-range requests with isolation headers. The Node suite exercises the OIDC authorization callback against a mock provider, including nonce, PKCE and signature checks. A real Cloudron installation remains unverified. |

## Repeat the graphics checks

Start the desktop and select **Check graphics**. Its terminal shows the DRM
nodes, Mesa renderer and Xorg initialization. You can run the full queries in
the browser terminal.

```sh
uname -m
ls -l /dev/dri
eglinfo -B -p gbm
DISPLAY=:0 glxinfo -B
grep -E 'glamor X acceleration|\(EE\)' /var/log/Xorg.0.log
```

For Vulkan and nested Wayland, install these packages in a disposable guest
disk. The app sets up the signed Debian source for the fixed mirror.

```sh
sudo apt-get -o Dir::Etc::sourcelist=/etc/apt/kerndesk.list \
  -o Dir::Etc::sourceparts=- install -y --no-install-recommends \
  vulkan-tools weston wayland-utils
vulkaninfo --summary
export DISPLAY=:0 XDG_RUNTIME_DIR="$(mktemp -d)"
weston --backend=x11 --renderer=gl --socket=kerndesk-wayland \
  --log=/tmp/kerndesk-weston.log &
weston_pid=$!
# Run after the socket exists in XDG_RUNTIME_DIR.
WAYLAND_DISPLAY=kerndesk-wayland wayland-info
WAYLAND_DISPLAY=kerndesk-wayland eglinfo -B -p wayland
kill "$weston_pid"
```

Direct DRM needs a separate guest boot without Xorg. The Weston probe
started as guest root and used an embedded seatd with VT binding disabled.

```sh
export XDG_RUNTIME_DIR="$(mktemp -d)"
export LIBSEAT_BACKEND=builtin SEATD_VTBOUND=0
weston --backend=drm --drm-device=card0 --renderer=gl --continue-without-input
```

The direct probe confirmed EGL 1.5, atomic modesetting and a connected
VirtIO-GPU output. Weston reported that GBM modifiers were unavailable.
The direct run used `--continue-without-input` and did not test input.

For native Hyprland, run seatd with `SEATD_VTBOUND=0` and access for the
guest's `video` group. Use the default `/run/seatd.sock` and create the
guest user's mode-0700 runtime directory under `/run/user/`. Launch from
the guest user with `DISPLAY` and `WAYLAND_DISPLAY` unset.

```sh
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export LIBSEAT_BACKEND=seatd SEATD_SOCK=/run/seatd.sock
export AQ_DRM_DEVICES=/dev/dri/card0
printf '%s\n' 'monitor=,preferred,auto,1' > "$XDG_RUNTIME_DIR/hyprland-probe.conf"
timeout 18 Hyprland --config "$XDG_RUNTIME_DIR/hyprland-probe.conf"
```

The native smoke test ran until the intentional timeout. KernDesk now
offers the same direct DRM path through the **Hyprland (experimental)**
profile.

On 2026-12-01, with the same Unkernel release and Chromium 156 on
SwiftShader, the profile rendered Foot 1.21.0 under Hyprland 0.55.2. Guest
udev made the three `kwinput` devices visible to libinput. A browser click
moved the guest cursor from (512, 320) to (160, 169), and typing into Foot
created a file in the guest's home directory. The UI waits for Foot's first
interactive shell prompt and a DRM frame before accepting display input.
Xorg and Openbox are the default profile.

Cold installations use Debian backports priority so APT can resolve
Hyprland's required libxkbcommon version. HTTP pipelining is disabled after
an initial cold install stalled while downloading both package indexes
through the browser Fetch bridge. Debian's seatd shutdown took about
31 seconds before Unkernel reported a clean ext4 disk and halted. The
Hyprland profile gives the guest 60 seconds to shut down.

## Automated checks

The production build passed the fresh-profile Chromium test in 5.7 minutes
on this runner. It installed Debian packages, presented the guest XTerm,
asserted the DRM, EGL and GLX results, rejected a second tab's disk lock, and
persisted a file entered with guest keyboard input across shutdown and
reload. All five Node tests passed. The Cloudron image also served health and
byte-range requests with a read-only container filesystem.

## Arch Linux ARM and Omarchy

The expanded profile builds an approximately 1.7 GiB EROFS image from 584
signature-verified packages, up from 363 in the first prototype. The lock
combines Omarchy's stable ARM64 channel and its Arch Linux ARM mirror, with
Omarchy's Hyprland stack taking precedence. The guest uses glibc 2.43,
Pacman 7.1, systemd-udevd 262,
libdrm 2.4.134, Mesa 26.2.5, Hyprland 0.56.2-7, Quickshell 0.3.2.r7.g2b4501a-1
and the Omarchy 4.5.0-3 packages.

On 2026-12-01, Chromium 156.0.8078.79 with SwiftShader booted the guest through
Unkernel 0.3.0-261130-3ef745b. Mesa reported a GBM/EGL context and the
`virgl` OpenGL ES renderer. Hyprland presented the `Virtual-1` output at
1024×640, registered `kwinput` devices and served the Wayland compositor,
seat, output and `xdg_wm_base` interfaces. Foot opened using Omarchy's
generated Tokyo Night configuration. In the first SwiftShader run, Hyprland
registered Quickshell's bar and background layers, but its widgets and menu
remained unresponsive. The expanded image verifies the Tokyo Night wallpaper
layer from Swaybg and provides Fuzzel as the app launcher. KernDesk starts
Foot before Quickshell so the compositor and terminal remain interactive
during shell startup. The shell and D-Bus logs are available under
`/run/user/1000/` inside the guest.

Two boot issues shaped the browser session. Omarchy's native startup cover
can obscure the canvas, so KernDesk starts the shell after the Wayland and
Hyprland control sockets are ready and skips the physical boot splash
handoff. Unkernel's overlay name must contain only lowercase ASCII letters
and digits. The image uses `archomarchy`, and startup checks that Unkernel
mounted the writable overlay on the data disk.

The browser end-to-end test (`test/browser/omarchy.spec.ts`) checks scanout
pixels, Wayland (`wl_compositor`, `wl_output`, `wl_seat`, `xdg_wm_base`),
Omarchy top-bar dock and 24-theme dropdown population, SSRF-safe Wisp outbound
HTTPS (`curl -fsSI https://example.com` returning `HTTP/2 200` using the
pre-seeded `/etc/ca-certificates/extracted/tls-ca-bundle.pem`), the Swaybg
wallpaper layer, the Fuzzel app launcher via `Super+Space`, mouse position, and
persistence of files created through the virtual keyboard across clean shutdown
and browser reload.

A second test (`test/browser/managed-omarchy.spec.ts`) opens the expanded image
in Chromium with a server-managed disk backed by the 32 MiB coherent 4 KiB-page
LRU `CloudDisk` cache and persistent server file descriptor (reducing full boot
`GET /api/desktop/disk` requests to ~17), writes a file, shuts down, and reads
the file from a hosted Node Unkernel session in a fresh browser context. The
hosted session streams `deflate-raw` frames and evdev input/control over
`/ws/desktop/display` (`Cloudron WS`), accepts keyboard input directly into
hosted Foot after waiting for `kwinput-keyboard` and post-map Hyprland IPC
readiness, reconnects instantaneously across a full browser reload via the warm
session banner, takes a live `fsfreeze` backup of the frozen ext4 disk, and
shuts the guest down cleanly. Seven Node integration tests (`test/server.test.ts`)
verify OIDC state/PKCE/nonce/signature checks, disk isolation, `SafeWispServer`
SSRF IPv4/IPv6/NAT64/Cloudron blocking, and `/ws/desktop/wisp` origin and
handshake enforcement. The tests ran on the local Linux runner; deployment and
backup transport on a live Cloudron instance remain unverified.

On 2026-12-01, Wayland clipboard sync (`wl-copy >/dev/null 2>&1` and `wl-paste`)
was verified inside hosted Omarchy (`hello-omarchy` round-trip), alongside the
24-theme switcher (`kerndesk-set-theme`), wallpaper cycler
(`kerndesk-cycle-wallpaper`), and auto-detected keyboard layouts (US, CH, CH-FR,
DE, FR, UK) applied via Hyprland 0.56 Lua `hl.config` IPC.

The expanded image includes Nautilus 51.1, Omarchy Chromium 148.0.7778.96,
LibreOffice 26.8.1, Neovim 0.12.6, btop, and Fuzzel 1.15.0. All binaries run
without ARMv8.3 SIGILL (`chromium --version` and `soffice.bin --version` exit 0),
and launcher wrappers (`kerndesk-launch-files`, `kerndesk-launch-browser`,
`kerndesk-launch-office`) configure Wayland/no-sandbox flags and disable missing
`org.freedesktop.portal.Settings` D-Bus activation (`ADW_DISABLE_PORTAL=1`,
`GTK_USE_PORTAL=0`). Full interactive window presentation of Nautilus,
Chromium, LibreOffice, and Quickshell widgets under software rendering remains
partial/slow; profile-specific Vulkan, PipeWire media, full XDG portal
behavior, and online upgrades remain open.

## Runtime hardening and verification (2026-12-01)

Tested on 2026-12-01 with Node `24.23.0`, Unkernel `0.3.0-261130-3ef745b`, the
pinned Debian 13.7 ARM64 image (`debian.erofs`), and Chromium `159.0.8154.6`
with ANGLE SwiftShader on a 2-core / 7.8 GiB RAM Linux runner:

- **Node integration & catalog suite (`npm test`, `npm run cloudron:verify`)**:
  All 14 tests passed, covering OIDC PKCE/nonce/signature verification, sliding
  session cookie renewal (`< 4h` remaining of the `8h` TTL), strict lease token
  fencing on `GET /api/desktop/disk-image?lease=…`, atomic disk-backed staged
  sync transactions (`/sync/begin` -> `PUT /sync/:id` -> abort/commit under a
  single per-owner lock), 64×64 FNV-1a dirty-tile hashing and packing (`0x03`),
  `SafeWispServer` IPv4/IPv6/NAT64/Teredo/documentation/Cloudron/SMTP-25
  blocking, and upload filename sanitization.
- **Browser E2E (persistent Chromium 159 profile + SwiftShader)**:
  Cold-installed and booted Debian Xorg/Openbox in adaptive `1c UP` worker mode
  (`HUD: 1c UP · Software GPU · 512.0s`, warm restart `15.5s`), verified
  non-black VirtIO-GPU scanout pixels, multi-tab Web Locks rejection, DRM
  `renderD128` + Mesa `virgl` EGL/GLX + Xorg `glamor X acceleration enabled`,
  XTerm keyboard input, browser-to-guest file upload (`#file-upload-input` ->
  `~/Downloads/hello-kerndesk.txt`), clean shutdown, and persistence of both
  files across reload.
- **Partial / environment-bound results**:
  - In Playwright's default incognito `browser.newContext()` on this 7.8 GiB
    RAM runner, Chromium 159 capped off-the-record OPFS writes at `416 MiB`
    (while `navigator.storage.estimate()` still reported `10 GiB`), causing the
    cold Debian `apt-get` install in `test/browser/desktop.spec.ts` to fail
    with `QuotaExceededError` at package 134/140 (`x11-xkb-utils`). On a
    disk-backed Chromium profile (or runners with larger RAM/incognito pools),
    the same build completed without quota errors.
  - `test/browser/omarchy.spec.ts` and `test/browser/managed-omarchy.spec.ts`
    were not re-run in this pass because the optional ~1.7 GiB
    `omarchy-4.5.0-3-desktop.erofs` image was not built locally.
- **v0.1.3 / v0.1.4 follow-up (2026-12-02)**:
  Removed the deprecated `misc.vfr` Hyprland 0.56 Lua key (eliminating the red
  startup config error banner), restored the Omarchy Quickshell top bar by
  default, added `Alt+F4` / `Super+Q` / one-click dock `✕ Close` window
  closing and full-stage proportional canvas scaling, and removed the
  server-side `KERNDESK_EXECUTION=cloudron` VM mode entirely (lowering Cloudron
  `memoryLimit` to 1 GiB). All 12 Node integration & catalog tests (`npm test`),
  `npm run typecheck`, `npm run build`, and `cloudron-versions.mjs --verify`
  passed on Node `24.23.0`. Full Omarchy EROFS browser runs and live Cloudron
  validation remain pending on the built `0.1.4` container image.

```sh
docker build --target omarchy-image --output type=local,dest=public/distros .
npm run build
KERNDESK_TEST_OMARCHY=1 npm run test:browser -- '/omarchy\.spec\.ts$'
KERNDESK_TEST_OMARCHY=1 npm run test:browser -- '/managed-omarchy\.spec\.ts$' --output managed-test-results
```

[Arch Linux ARM Hyprland package](https://archlinuxarm.org/packages/aarch64/hyprland),
[Arch Linux ARM mirror used for the image](https://arm-stable-mirror.omarchy.org/aarch64/),
[Omarchy stable aarch64 index](https://pkgs.omarchy.org/stable/aarch64/omarchy.db),
[Omarchy source inspected](https://github.com/omacom/omarchy/tree/2b2ef0a78053ad77676be4f4366819f767705da5).
