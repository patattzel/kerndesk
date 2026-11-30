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
| Wayland | Weston 14.0.2 started with its X11 backend and GL renderer. The guest Wayland client enumerated `wl_compositor`, `wl_output` and `xdg_wm_base`. |
| Hyprland | Debian trixie-backports offered ARM64 Hyprland 0.55.2. |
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

Hyprland requires separate nested and direct DRM tests. For the direct test,
release Xorg's DRM master before launching the compositor and capture
Aquamarine's seat, output and GBM logs. The Xorg check alone supplies no
evidence about this path.

## Arch Linux ARM and Omarchy

The Arch Linux ARM `core`, `extra` and `alarm` indexes contained aarch64
glibc 2.43, Pacman 7.1, systemd 262, Mesa 26.3, libdrm 2.4 and Hyprland
0.57.2-2. Omarchy's stable aarch64 index contained Omarchy 4.5.0-3 and its
Hyprland 0.56.2-7 and Aquamarine builds. Each of Omarchy's 21 immediate
dependency names was present or provided across those indexes. This check
did not resolve version constraints, transitive dependencies or signatures.

Omarchy's ARM64 package templates explicitly select Arch Linux ARM and the
Omarchy ARM64 repository. Its install steps configure user and system
services, sessions, Btrfs snapshot tooling and platform-specific boot
components. Unkernel owns the kernel and boot path, and KernDesk currently
uses an ext4 write layer. An Arch prototype therefore needs an ARM64
`kwroot` image and compatible init, followed by graphics and session tests.
Probe Pacman, glibc and the compositor binaries against Unkernel's emulated
ARMv8.0-A baseline and supported extensions before layering on Omarchy's
desktop configuration.

[Arch Linux ARM Hyprland package](https://archlinuxarm.org/packages/aarch64/hyprland),
[Arch Linux ARM mirrors](https://mirror.archlinuxarm.org/aarch64/),
[Omarchy stable aarch64 index](https://pkgs.omarchy.org/stable/aarch64/omarchy.db),
[Omarchy source inspected](https://github.com/omacom/omarchy/tree/2b2ef0a78053ad77676be4f4366819f767705da5).
