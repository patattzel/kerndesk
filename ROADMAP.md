# Roadmap

## 0.1 · Browser desktop prototype (Completed)

- Boot Debian ARM64 in an Unkernel worker with VirtIO-GPU, WebGL2, and optional WebGPU Vulkan.
- Persist a local ext4 overlay with per-profile Web Locks and Cloudron OIDC packaging.

## 0.2 · Wayland, Hyprland & Omarchy 4.5 (Completed)

- Build a reproducible, signature-verified Arch Linux ARM + Omarchy 4.5 EROFS image (584 pinned packages).
- Run Hyprland natively over VirtIO-GPU (`virgl` in browser, `llvmpipe` hosted on Cloudron) with Tokyo Night wallpaper, 24 live Omarchy themes, Foot, Fuzzel, Neovim, and btop.
- Integrate Kernbox foundation: SSRF-safe Wisp v1 TCP/UDP internet relay, WebSocket `deflate-raw` display/input streaming, coherent 32 MiB LRU CloudDisk caching, persistent server file descriptors, warm hosted session instant reconnect, auto-detected keyboard layouts (`US`/`CH`/`DE`/`FR`/`UK`), Wayland clipboard sync, dynamic display resizing, and WebAudio output.
- Optimize cold & warm startup via parallel early-boot `seatd`/`udev`/`dbus`, pre-seeded TLS CA bundle, and persistent core `fontconfig` caching.

## 0.3 · Full Omarchy App & Shell Parity (Next)

- Verify interactive Quickshell bar/widgets across hardware WebGL2 adapters and software compositing.
- Complete graphical verification and tuning for Nautilus (GTK4/glycin), Omarchy Chromium, and LibreOffice under Wayland.
- Add PipeWire media bridge and full XDG Desktop Portal integration.
- Design signed package updates against persistent user disks.

## 0.4 · Cloudron Community App Release

- Verify live deployment, OIDC, WebSockets, and backup/restore on a production Cloudron 10+ server.
- Publish tested GHCR `--target with-omarchy` image and pin its immutable digest in `CloudronVersions.json`.
