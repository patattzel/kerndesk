# Roadmap

## 0.1 · Browser desktop prototype

- Boot Debian ARM64 in an Unkernel worker.
- Render an Xorg and Openbox session through VirtIO-GPU and WebGL2. Enable
  guest Vulkan when a browser WebGPU adapter is available.
- Persist a local ext4 overlay and guard writes with a per-profile Web Lock.
- Package the HTTP and OIDC service for Cloudron. Run browser and container
  checks in GitHub Actions.

## Wayland and Hyprland

- Exercise keyboard and mouse input in the direct DRM compositor session.
  Verify rendering and input with a Wayland client attached.
- Develop a repeatable guest session launcher for native Hyprland.
  Exercise its nested backend against a compositor with `wl_compositor`
  v6. Keep Debian and Xorg as the baseline during experiments.
- Run the graphics suite with a hardware browser adapter and with WebGPU
  unavailable. Check current Firefox and Safari when they meet the runtime
  requirements.

## Arch Linux ARM and Omarchy

- Build a pinned Arch Linux ARM root image with the upstream `kwroot`
  conventions and a cleanly stoppable init. Verify normal and persistent boot.
- Resolve Arch Linux ARM and Omarchy ARM64 packages using their signed
  repositories. Test the default package set and flag instruction-set,
  service, session and kernel constraints.
- Bring up a minimal Hyprland session before adding Omarchy's user-space
  defaults. Select only the pieces relevant to the browser guest.
- Measure boot, compositor startup and storage cost before choosing the
  default profile.

## Cloudron Community App and backups

- Install the candidate image on Cloudron and check actual OIDC, restored
  uploads, HTTP ranges and browser isolation through its reverse proxy.
- Implement the authenticated disk snapshot flow in the architecture.
- Publish a tested image and a CloudronVersions.json entry that pins its
  immutable digest. Include corresponding source and third-party notices.
