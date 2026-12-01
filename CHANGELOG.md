# Changelog

All notable changes to KernDesk will be documented in this file.

## [0.1.1] - 2026-12-01

- **SMP Multi-Core Worker Engine for Cloudron Browser Mode:** Unlocks `worker: true` + `shared: true` + 2–4 SMP vCPUs + 1536 MiB RAM (`[1024, 768]` fallback) on Cloudron via a new HTTP `Range` disk endpoint (`/api/desktop/disk-image`) backed by Unkernel's `HttpDisk` (256 KiB chunks + 4 MiB read-ahead + local IndexedDB CoW overlay) with coalesced dirty-block writeback on periodic sync, manual **Sync**, and clean shutdown — keeping the browser UI thread completely free and eliminating per-write HTTPS stalls.
- **Smooth VirtIO-GPU & Input Pacing:** Enables Hyprland `misc.vfr = true` and fast VirtIO-GPU defaults (`animations`, `blur`, and `shadow` off by default, with a live **FX: Fast / Full** toggle in the top bar), coalesces `pointermove` events to once per `requestAnimationFrame`, detects software GPU fallback in the HUD, and boosts hosted WebSocket frame pacing (~22 FPS active).
- **Floating Omarchy Desktop Dock:** Starts Omarchy with a floating Tokyo Night glass dock inside the desktop stage (visible in both windowed and Fullscreen modes, with auto-hide/pin toggle) featuring app launchers (`Apps`, `Foot`, `Files`, `Web`, `Nvim`, `btop`, `Office`), Hyprland workspaces (`1`–`4`), one-shot **`❖ Super`** key, and faster Quickshell startup.
- **Full Desktop Keyboard Shortcuts in the Browser:**
  - **Fullscreen Keyboard Lock** (`navigator.keyboard.lock`) automatically forwards real `Super+Space`, `Super+Return`, `Super+W`, `Super+1–4`, `Alt+Tab`, and `Ctrl+W` straight into Omarchy.
  - **Windowed `Super` Key Alias** (`Ctrl+Alt → Super` by default, preserving `AltGr` for CH/DE/FR keyboards, plus `Left Alt → Super` and `Native Super only` options), one-shot **Sticky `❖ Super`**, and a clickable **`⌘ Keys`** Shortcuts popover.
- **Clearer JSPI Diagnostics:** Proactive, actionable browser guidance when WebAssembly JSPI is disabled (e.g. Microsoft Edge Enhanced Security Mode).

## [0.1.0] - 2026-12-01

- Complete web-native **Omarchy 4.5** Linux desktop (Arch Linux ARM + Hyprland 0.56 Wayland, 584 pinned signature-verified packages) with Tokyo Night wallpaper, 24 live Omarchy themes, Foot, Fuzzel, Neovim, btop, Nautilus, Omarchy Chromium, LibreOffice, and Quickshell.
- Dual execution modes sharing one persistent 4 GiB sparse `ext4` disk per Cloudron user:
  - `KERNDESK_EXECUTION=browser` (client WebAssembly + WebGL2/WebGPU + coherent 32 MiB LRU CloudDisk cache)
  - `KERNDESK_EXECUTION=cloudron` (isolated SMP Unkernel worker on Cloudron with `deflate-raw` WebSocket frame streaming and warm session instant reconnect)
- Native **Cloudron OIDC SSO** (PKCE + Nonce + RS256 JWKS), SHA-256 `[iss, sub]` disk isolation, and live `fsfreeze` Cloudron backup/restore hooks (`persistentDirs`, `backupCommand`, `restoreCommand`).
- In-process SSRF-safe **Wisp v1 TCP/UDP relay** (`/ws/desktop/wisp` and internal loopback) blocking loopback, RFC1918, metadata, NAT64, 6to4, and Cloudron-internal IP ranges.
- Omarchy Tokyo Night web UI with quick-launch dock, auto-detected keyboard layouts (`US`, `CH`, `CH (FR)`, `DE`, `FR`, `UK`), bidirectional Wayland clipboard, dynamic display resize, WebAudio, and docked guest terminal.
- Cloudron Community App catalog (`CloudronVersions.json`) and automated GHCR release workflow.
