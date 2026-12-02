# KernDesk Compatibility Notes

## `v0.2.0` — Native x86_64 Arch Linux + Omarchy 4.6 (`rc`) + Selkies 2.2

- **Date:** 2026-12-02
- **Architecture:** `linux/amd64` native container (`ghcr.io/linuxserver/baseimage-selkies:arch` + Omarchy `rc` channel)
- **Streaming engine:** Selkies 2.2.1 (`pixelflux` 2.2.3 headless Smithay Wayland compositor + `pcmflux` 2.2.1 Opus audio) over HTTPS WebSockets
- **Browser compatibility:**
  - **Safari (macOS & iPadOS):** WebCodecs H.264 hardware decode over WebSockets, browser CSS cursors, touch & trackpad support, no WebAssembly JSPI or SharedArrayBuffer requirement.
  - **Chrome / Edge / Brave:** WebCodecs H.264/VP9 hardware decode, Fullscreen Keyboard Lock (`navigator.keyboard.lock`) for `Super`, `Alt+Tab`, `Ctrl+W`, two-way text & image clipboard.
  - **Firefox:** WebCodecs / software fallback H.264/VP9 over WebSockets, browser CSS cursors, two-way clipboard.
- **Compositor modes:**
  - `labwc` (`WLR_RENDERER=pixman` on CPU VPS): Ultra-low CPU, 60 FPS compositing, full Omarchy 4.6 themes/apps/Waybar/window controls.
  - `hyprland` (`AQ_BACKENDS=wayland`): Full Omarchy 4.6 Hyprland + Quickshell; auto-selected when `/dev/dri/renderD*` GPU is attached, manually selectable in software `llvmpipe` mode with automatic fallback to `labwc` on early exit.
- **Cloudron verification:**
  - Automated CI & release smoke tests run the built container with `--read-only`, `--tmpfs /run`, `--tmpfs /tmp`, and `-v /app/data`, verify `/health`, `/api/runtime`, `/api/desktop/themes`, live `POST /api/desktop/start` spawning an isolated Selkies Wayland session, `/desktop/` HTML5 client serving, `/desktop/api/status` Unix-socket reverse proxy, and `POST /api/desktop/stop`.
