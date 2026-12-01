# Changelog

All notable changes to KernDesk will be documented in this file.

## [0.1.0] - 2026-12-01

- Complete web-native **Omarchy 4.5** Linux desktop (Arch Linux ARM + Hyprland 0.56 Wayland, 584 pinned signature-verified packages) with Tokyo Night wallpaper, 24 live Omarchy themes, Foot, Fuzzel, Neovim, btop, Nautilus, Omarchy Chromium, LibreOffice, and Quickshell.
- Dual execution modes sharing one persistent 4 GiB sparse `ext4` disk per Cloudron user:
  - `KERNDESK_EXECUTION=browser` (client WebAssembly + WebGL2/WebGPU + coherent 32 MiB LRU CloudDisk cache)
  - `KERNDESK_EXECUTION=cloudron` (isolated SMP Unkernel worker on Cloudron with `deflate-raw` WebSocket frame streaming and warm session instant reconnect)
- Native **Cloudron OIDC SSO** (PKCE + Nonce + RS256 JWKS), SHA-256 `[iss, sub]` disk isolation, and live `fsfreeze` Cloudron backup/restore hooks (`persistentDirs`, `backupCommand`, `restoreCommand`).
- In-process SSRF-safe **Wisp v1 TCP/UDP relay** (`/ws/desktop/wisp` and internal loopback) blocking loopback, RFC1918, metadata, NAT64, 6to4, and Cloudron-internal IP ranges.
- Omarchy Tokyo Night web UI with quick-launch dock, auto-detected keyboard layouts (`US`, `CH`, `CH (FR)`, `DE`, `FR`, `UK`), bidirectional Wayland clipboard, dynamic display resize, WebAudio, and docked guest terminal.
- Cloudron Community App catalog (`CloudronVersions.json`) and automated GHCR release workflow.
