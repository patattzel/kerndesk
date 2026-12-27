# Changelog

All notable changes to KernDesk will be documented in this file.

## [0.4.1] - 2026-12-27

- Wait for the nested Wayland desktop before connecting Studio. Recover once from an early labwc bus error while the stream server is alive.
- Keep an additional Studio tab on standby. Choose **Use Studio here** to move the display, or **Session → Reconnect display** to refresh the stream while keeping apps open.
- Prepare common read-only Linux image ranges in parallel on the first Omarchy boot and show the amount prepared. Skip this work for Data Saver and previously warmed images.
- Open a bare Studio Chromium launch in a separate guest profile. Use `KERNDESK_CHROMIUM_PROFILE=persistent chromium` for the existing saved profile. Remove the redundant GPU sandbox switch.

## [0.4.0] - 2026-12-27

- Choose Omarchy in the browser or keep your native Studio desktop. KernDesk remembers the choice on each device.
- Run ARM64 Arch Linux with Omarchy 4.6.3, Hyprland and a private writable disk through unkernel. Use sudo and pacman inside the guest. Studio remains available with its existing home directory, Selkies and agent access.
- Save changes to a private disk on Cloudron. Protect each disk with a single writer, staged saves and session-only access.
- Start the terminal while the Omarchy menu loads. Reuse unchanged Linux image blocks on subsequent boots and check just the four catalog packages.
- Render articles in Studio's OmaFeed with GTK to avoid a WebKit sandbox startup failure.

## [0.3.4] - 2026-12-27

- Open **Apps** in the toolbar to add Hype, OmaCharts, OmaFeed and OmaDesign to your personal launcher. Open an app immediately or remove its shortcut without losing files or closing windows.
- Bundle the four checksum-pinned packages in the image. Keep the default launcher compact and preserve custom entries.
- Show only the current folder in the default terminal prompt. Size new Foot windows for btop and keep customised terminal settings.
- Test the catalog in Chrome and Wayland, including launcher persistence, profile isolation and browser-session permissions.

## [0.3.3] - 2026-12-27

- Run btop as the ordinary desktop user. Remove the Arch package's extra file capabilities during the image build so the kernel allows it to start on Cloudron.
- Repair the stock Neovim theme link that pointed into the image skeleton. Leave user files and custom links untouched.
- Add checks for the system monitor and editor theme in a real desktop session. Document the Chromium keyring prompt and mouse controls.

## [0.3.2] - 2026-12-27

- Keep applications launched from the dock open during Studio theme changes. Reload Waybar colours without restarting the panel. Upgrade only unmodified configuration files.
- Hide redundant Foot modes, boot recovery, printing, CMake GUI and user service tools in the launcher. Archive the older stock Activity Monitor duplicate and preserve restored or edited launchers.
- Link to the searchable KernDesk documentation with screenshots, shortcuts, agent setup and a video trimming walkthrough.

## [0.3.1] - 2026-12-27

- Refresh Omarchy to 4.6.3 or newer. Require Folio, Omawrite, Omaview, Omacalc and Omacut. Move unused stock web shortcuts and duplicate launchers to a per-user archive.
- Fit the Wayland desktop to the browser and check its actual resolution at two window sizes in Chrome. Ship matching Selkies 2.3.2 server and web assets.
- Show the active desktop and explain Hyprland fallback. Keep the stream connected during theme and status updates. Confirm before closing applications.
- Simplify login, the session menu and dock. Match the toolbar to the selected Omarchy theme. Add Omawrite and Omacalc shortcuts while preserving customised configurations.
- Default new API tokens to read access for 30 days. Clear the generated secret and copy snippets on dialog close.

## [0.3.0] - 2026-12-23

- **Scoped Personal API Tokens (`kdk_`) & API/MCP UI Modal:** Adds SHA-256 hashed personal access tokens (`/app/data/tokens.json`, `0600`) with `read < exec < full` scopes, OIDC-gated `/api/tokens` management, and a top-bar **API / MCP** modal for connecting external AI agents (including [Rakazo for Cloudron](https://github.com/patattzel/rakazo-cloudron)).
- **Per-Bot Workspace Isolation (`X-Kerndesk-Workspace`) & Wayland Automation APIs:** Adds privilege-separated (`setpriv --no-new-privs`) endpoints for `POST /api/desktop/exec` (JSON + NDJSON streaming), `GET|POST /api/desktop/files` (scoped to `~/Workspaces/<slug>`), `POST /api/desktop/screenshot` (`grim` PNG + active window via compiled MIT `wlrctl`), `POST /api/desktop/actions` (pointer, scroll, keyboard via `wtype`, clipboard via `wl-copy`, launch/focus), and `WS /api/desktop/pty` (raw and Rakazo binary framing).
- **Streamable HTTP MCP (`2025-03-26`) at `/mcp`:** Exposes 9 desktop, GUI, shell, and file tools (`kerndesk_status`, `kerndesk_start`, `kerndesk_stop`, `kerndesk_screenshot`, `kerndesk_actions`, `kerndesk_exec`, `kerndesk_list_files`, `kerndesk_read_file`, `kerndesk_write_file`) with multi-part `image/png` vision observations.
- **Reproducible Base Image Pin & Vendored `wlrctl`:** Pins `baseimage-selkies:arch` to the Omarchy 4.6 Python 3.13 ABI digest and builds vendored MIT `wlrctl` `v0.2.2` natively in the container image.

## [0.2.3] - 2026-12-02

- **Native File Open/Save Dialogs (`xdg-desktop-portal-gtk`):** Installs and runs `xdg-desktop-portal` + `xdg-desktop-portal-gtk` on each user's private D-Bus + Wayland session (`org.freedesktop.portal.FileChooser`, verified live in CI), fixing file saving in **Omawrite** and file opening in **Omaview** and **Chromium**.
- **Drag-and-Drop Uploads Directly Into `$HOME` (Folio):** Sets `SELKIES_FILE_MANAGER_PATH="${HOME}"` so drag-and-drop uploads from your browser land right in your home folder where **Folio** displays them immediately (instead of inside `~/Desktop`).
- **Working Activity Monitor, TUI & Web Apps + Cleaner App Launcher:** Adds `/usr/local/bin/xdg-terminal-exec` + `~/.config/xdg-terminals.list` (`foot.desktop`) so **Activity Monitor (`btop`)**, **Neovim**, and all Omarchy TUI launchers open cleanly; configures `chromium.desktop` / `folio.desktop` / `omawrite.desktop` defaults in `mimeapps.list`; and hides non-installed/container-incompatible `.desktop` entries (`omarchy-agent`, `Herdr`, `Game Vibes`, `avahi`, `xterm`, etc.) so `fuzzel` only lists working apps.
- **Readable Retina/HiDPI Fonts & macOS Safari UX Polish:** Enables `SELKIES_USE_CSS_SCALING=true` and `SELKIES_MAC_CMD_AS_CTRL=true` (so macOS `⌘+C`/`⌘+V`/`⌘+S` work naturally), raises GTK/Qt/Foot/Fuzzel/Waybar/Dock/Labwc font & icon sizes, removes the floating browser `Omarchy 4.6 Native Desktop` iframe tooltip, repositions the hidden-bar `▼ KernDesk` tab away from the centered clock, replaces misleading `Super+` hints with browser-safe `Ctrl+Alt+*` bindings, and migrates existing Cloudron users automatically (`KERNDESK_SKEL_VERSION=3`).

## [0.2.2] - 2026-12-02

- **Floating Omarchy 4.6 Bottom Dock & Clean Top Bar:** Replaced the crowded top window bar (which overlapped once several windows were open) with a clean minimal Omarchy 4.6 top bar (`◉ Omarchy`, centered clock, CPU/RAM/Volume) plus a **floating rounded Omarchy bottom glass dock** featuring pinned Omarchy 4.6 apps (`Apps`, `Foot`, `Folio`, `Chromium`, `Omawrite`, `Omaview`, `btop`) and an icon-only open-windows strip (`wlr/taskbar` with live theme colors).
- **Fix App Launcher (`fuzzel`) & Omarchy App Execution Without systemd:** Added container-safe `/usr/local/bin/uwsm-app` and `/usr/local/bin/uwsm` shims so Omarchy 4.6 `.desktop` entries and launcher scripts no longer fail with `Failed to connect to user scope bus via local transport`, and configured `terminal=foot -e` in `fuzzel.ini`.
- **Fix Foot 1.25+ Config & Chromium CPU GPU Warnings:** Updated `foot/theme.ini` and `kerndesk-apply-theme.sh` from `[colors]` to `[colors-dark]` (verified via `foot --check-config` in CI), added `--disable-gpu --disable-gpu-compositing` to the Chromium wrapper on CPU-only hosts, and added automatic config migration (`KERNDESK_SKEL_VERSION=2`) so existing Cloudron users receive all UI/config fixes automatically without touching personal files.

## [0.2.1] - 2026-12-02

- **Fix Nested Wayland Compositor Startup on Cloudron (`labwc` seat/DRM error):** Explicitly force `WLR_BACKENDS=wayland`, `WLR_RENDERER=pixman`, `WLR_RENDERER_ALLOW_SOFTWARE=1`, `WLR_NO_HARDWARE_CURSORS=1`, and `unset DISPLAY` in `kerndesk-user-session.sh`, default `auto` mode to `labwc` (never attempting DRM/libseat/video/input group access on Cloudron hosts with `/dev/dri`), and probe `wayland-1` with a real Unix-socket connect before starting the nested compositor.
- **Stronger Live Container Smoke Tests:** CI and release workflows now wait 4 seconds after starting a session and assert inside the running `--read-only` container that `labwc`, `$XDG_RUNTIME_DIR/wayland-0`, and `waybar` all remain live and healthy.

## [0.2.0] - 2026-12-02

- **Native x86_64 Arch Linux + Omarchy 4.6 (RC) + Selkies 2.2 Architecture:** Replaces WebAssembly ARM64 CPU emulation (Unkernel) with real native x86_64 Arch Linux & **Omarchy 4.6 (`rc` channel)** streamed at **60 FPS** via **Selkies 2.2 (`pixelflux` headless Wayland compositor + WebCodecs H.264/VP9 over HTTPS WebSockets + zero-lag browser CSS cursors + Opus audio + two-way clipboard + file manager)**. Works smoothly in Safari, Chrome, Firefox, and iPadOS with near-instant app launches and zero CPU emulation overhead.
- **Omarchy 4.6 Native Apps & Live Themes:** Ships official `omarchy` and `omarchy-settings` packages from Omarchy's pinned RC snapshot (`rc-mirror.omarchy.org` + `pkgs.omarchy.org/rc`), including **Folio** file manager, **Omaview** media viewer, **Omawrite** Markdown editor, **Omacalc**, **Foot**, **Fuzzel**, **Neovim**, **btop**, **lazygit**, **Chromium** (Wayland-native container wrapper), **Waybar**, **Hyprland**, **Quickshell**, and 24+ live-switchable Omarchy themes.
- **Dual Wayland Compositor Support:** Defaults on CPU-only Cloudron VPSes to **Omarchy 4.6 Studio (`labwc` + `pixman` 60 FPS + Omarchy Waybar & window close/maximize controls)** for minimal CPU usage and crisp website-like responsiveness, with one-click switching to **Omarchy 4.6 Tiling (`Hyprland` + `Quickshell`)** and automatic fallback if nested Hyprland cannot initialize.
- **Privilege-Separated Multi-User Isolation & 100% Native Cloudron Backups:** Each authenticated Cloudron OIDC user (`sha256([iss, sub])`) gets a persistent isolated Linux account (`omabox000`–`omabox255`, UID/GID `2000`–`2255`), a `chmod 700` home directory under `/app/data/users/`, private `XDG_RUNTIME_DIR`, private D-Bus & PulseAudio, `--no-new-privs` via `setpriv`, and a kernel-DAC-isolated Selkies Unix domain socket (`02750 <uid>:cloudron`). Cloudron backs up and restores `/app/data` natively with no custom disk images or sync hooks, and automatic idle reaping reclaims RAM after 20 minutes of inactivity.

## [0.1.4] - 2026-12-02

- **Pure Client-Side Unkernel Architecture (Removed `KERNDESK_EXECUTION=cloudron`):** Removed the server-side ARM64-in-WASM / CPU `llvmpipe` hosted VM engine, WebSocket display streamer (`/ws/desktop/display`), legacy unatomic `/api/desktop/disk` routes, and warm-reconnect UI (~1,750 lines removed). Every Omarchy session now runs directly on the user's device via hardware-accelerated WebGL2 while Cloudron stays a fast, multi-user backend for OIDC SSO, lease-fenced `HttpDisk` storage, atomic staged delta sync, Cloudron backups, and the SSRF-safe Wisp relay.
- **Lower Cloudron Memory Footprint:** Reduced `CloudronManifest.json` `memoryLimit` from 3 GiB down to **1 GiB** since no guest VMs ever run inside the Cloudron container.

## [0.1.3] - 2026-12-02

- **Fix Hyprland 0.56 Startup Config Error Banner:** Removed the deprecated `misc.vfr` key from `/usr/local/share/kerndesk/omarchy.lua` and `kerndesk-session.lua`, eliminating the red `unknown config key 'misc.vfr'` error banner at the top of the Omarchy desktop.
- **Restore Omarchy Top Bar & One-Click Window Closing:** Re-enabled the Omarchy Quickshell top bar by default in browser mode (can still be disabled via `KERNDESK_ENABLE_QUICKSHELL=0`), added `Alt+F4` and `Super+Q` close-window bindings in Hyprland alongside `Super+W`, and added a one-click **`✕ Close`** button directly to the floating glass dock (working in both browser and hosted Cloudron modes).
- **Full-Stage Proportional Display Scaling & Fullscreen Fix:** Scales the desktop canvas proportionally to fill the browser stage cleanly without huge black borders while preserving exact 1:1 pointer coordinates, remembers the chosen display resolution across sessions, fixes `.stage:fullscreen` CSS styling, and keeps the auto-hidden dock subtly peeking at the bottom edge so it is never lost.

## [0.1.2] - 2026-12-01

- **Atomic Staged Cloudron Disk Sync & Strict Lease Fencing:** Replaced unguarded disk-image reads and multi-PUT live writes with lease-scoped `GET /api/desktop/disk-image?lease=…` and atomic disk-backed sync transactions (`/api/desktop/sync/begin` → `PUT /sync/:id` → `/commit` under a single per-owner lock + `datasync()`), ensuring Cloudron `backup()` can never observe a torn `ext4` disk. Browser `CloudOverlaySyncer` captures a single-transaction IndexedDB snapshot (briefly quiesced via `fsfreeze` on live Omarchy checkpoints) and uploads only changed 4 KiB blocks via 64-bit FNV-1a delta hashing (0 bytes uploaded when unchanged).
- **64×64 Dirty-Tile WebSocket Delta Streaming:** Hosted Cloudron mode (`KERNDESK_EXECUTION=cloudron`) hashes 64×64 framebuffer tiles via zero-copy FNV-1a and streams compact `0x03` delta packets whenever <= 60 % of tiles change (falling back to `0x01` keyframes on resize/large updates), paired with an ordered client decode queue + `requestFullFrame` resync, input-driven frame scheduling (no idle `requestFrame()` spinning), and a bounded sequential control queue.
- **Hardened SSRF-Safe Wisp Relay & Sliding OIDC Sessions:** Added bidirectional TCP/WebSocket backpressure (`sock.pause()`/`resume()`, batched `PACKET_CONTINUE` with `drain`), connected UDP sockets, IPv4/IPv6 documentation + Teredo + outbound SMTP port 25 blocking, and automatic sliding OIDC session renewal (`< 4h` remaining of the `8h` TTL) on `/api/session` and lease heartbeats.
- **File Uploads & Unified Omarchy UX:** Added Drag & Drop and top-bar **Upload** support (`POST /api/desktop/upload` + browser exec upload, 25 MiB cap → `~/Downloads/<safeName>`), consolidated duplicate docks into one floating Tokyo Night glass dock, added lazy Terminal PTY connection and `beforeunload` protection for active local browser sessions.
- **Guest & Packaging Optimizations:** Adaptive `1c UP` worker mode on <= 2-core hosts (avoiding SMP spinlock contention) and `2–4c SMP` on >= 4 cores, opt-in WebGPU (`?vk=1`) and Quickshell (`KERNDESK_ENABLE_QUICKSHELL=1`), pre-built GTK icon caches + background `fc-cache` warming, `tmpfs` APT scratch dirs for Debian profiles, slimmer `with-omarchy` Docker image (without unused `debian.erofs`), cgroup memory limit warning, and Cloudron `memoryLimit` raised to 3 GiB.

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
