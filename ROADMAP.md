# Roadmap

## 0.1 · Browser desktop prototype

- Boot Debian ARM64 in an Unkernel worker.
- Render an Xorg and Openbox session through VirtIO-GPU and WebGL2. Enable
  guest Vulkan when a browser WebGPU adapter is available.
- Persist a local ext4 overlay and guard writes with a per-profile Web Lock.
- Package the HTTP and OIDC service for Cloudron. Run browser and container
  checks in GitHub Actions.

## Wayland and Hyprland

- Provide a native Hyprland profile with its own disk and verify pointer
  motion, keyboard input and persistence with the Foot Wayland terminal.
- Validate additional Wayland clients, desktop shortcuts and session
  services. Exercise the nested backend against a compositor that provides
  `wl_compositor` v6.
- Run the graphics suite with a hardware browser adapter and with WebGPU
  unavailable. Check current Firefox and Safari when they meet the runtime
  requirements.

## Arch Linux ARM and Omarchy

- The experimental profile builds an Arch Linux ARM `kwroot` image from
  pinned signed packages and starts Hyprland, the Omarchy shell and Foot.
- Verify more Omarchy applications and theme changes. Define the subset of
  desktop services the browser can support, including PipeWire and portals.
- Design signed package updates and test them against existing browser disks.
- Measure cold boot, compositor startup and storage on more browsers and
  hardware before promoting the profile.

## Cloudron Community App and backups

- Install the candidate image on Cloudron and verify OIDC, HTTP ranges and
  backup restoration through the platform.
- Verify concurrent hosted users and improve browser-mode disk latency.
- Add opt-in import for browser-local prototype disks.
- Publish a tested image and a CloudronVersions.json entry that pins its
  immutable digest. Include corresponding source and third-party notices.
