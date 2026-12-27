<p align="center"><img src="logo.png" alt="" width="86" /></p>

<h1 align="center">KernDesk</h1>

<p align="center">
  <a href="https://patattzel.github.io/kerndesk/"><strong>Documentation</strong></a> ·
  <a href="https://patattzel.github.io/kerndesk/guide/getting-started">Installation</a> ·
  <a href="https://patattzel.github.io/kerndesk/guide/apps">Omarchy apps</a> ·
  <a href="https://patattzel.github.io/kerndesk/guide/api-and-mcp">API &amp; MCP</a> ·
  <a href="https://patattzel.github.io/kerndesk/guide/faq">FAQ</a>
</p>

**New in 0.4.1** · Move a [Studio display](docs/guide/desktop.md) between tabs with **Use Studio here**. Reconnect a frozen stream without closing your windows. The first browser boot now prepares Linux image blocks in parallel and shows progress.

**0.4.0** · [Omarchy in the browser](docs/guide/browser.md) runs Hyprland in a per-user ARM64 Linux guest with sudo, pacman and a disk saved on Cloudron. Studio and its agent APIs remain available. Choose a desktop at sign-in.

In Studio, KernDesk runs a private Arch Linux desktop for each Cloudron user. Omarchy apps run natively on the x86_64 host. Selkies 2.3.2 streams Wayland over HTTPS WebSockets with a target of 60 FPS. Actual frame rate depends on the workload, host and connection.

[![KernDesk Studio desktop](docs/public/desktop.jpg)](https://patattzel.github.io/kerndesk/guide/what-is-kerndesk)

**Upgrading from 0.3.1?** Save your work before switching themes. Upgrade to 0.3.2 to keep dock-launched apps open during theme changes. [Custom Waybar settings](https://patattzel.github.io/kerndesk/guide/desktop#change-the-theme).

## Using the desktop

- Sign in with Cloudron. Opening KernDesk starts your desktop or reconnects to the running session. Your private home under `/app/data/users/` is part of Cloudron backups.
- **Studio** uses labwc and software rendering. **Auto** chooses Studio. Choose **Session → Preferred desktop** to try experimental Hyprland. If it exits during startup, the toolbar reports **Studio · fallback**. Switching desktops closes open apps after confirmation.
- **Session → Theme** changes the desktop and toolbar together. Use **Fullscreen** or hide the toolbar for more space. Open the Selkies sidebar on the left for display, clipboard and file controls. The desktop follows the browser viewport by default. If you previously set a fixed resolution in your browser, turn off manual sizing in Display settings.
- Open apps from the Omarchy menu or right-click the desktop. The dock keeps Terminal, Files, Chromium and Omawrite alongside running apps. Updates to these shortcuts and panels replace only unmodified defaults from 0.3.0 and 0.3.1.
- **Session → Stop** releases the desktop. Save work first. Closing the tab leaves the session running until the idle timeout.

### Omarchy applications

Use the **Omarchy** menu or right-click an empty area in Studio to open Folio (files), Omawrite (Markdown), Omaview (media), Omacalc (calculator) or Omacut (trim a video). Foot, Chromium, Neovim, btop and lazygit are available too.

Open **Apps** in the KernDesk toolbar to add **Hype** (slides), **OmaCharts** (charts), **OmaFeed** (RSS) or **OmaDesign** (graphics). Choose **Open** to launch one or **Remove** to hide its shortcut. The [catalog](https://patattzel.github.io/kerndesk/guide/apps#app-catalog) manages per-user shortcuts for software included in the image. Removing a shortcut keeps your files, settings and running windows.

On first login after this update, KernDesk moves unmodified stock web links, agent shortcuts and duplicate launchers to `~/.local/share/kerndesk/stock-launchers/`. To restore an entry, copy its `.desktop` file back to `~/.local/share/applications/`. This runs once per user. Edited and custom launchers stay in place.

## Install on Cloudron (Cloudron 10+ Community App)

1. Open your Cloudron Dashboard → **App Store** → **Add custom app / Community app**.
2. Paste the version catalog URL:
   ```text
   https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
   ```
3. Or install via the Cloudron CLI:
   ```sh
   cloudron install --versions-url https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
   ```

## Configuration (`/app/data/config.env`)

Optional defaults can be customized via Cloudron File Manager in `/app/data/config.env` (or via `cloudron env set`):

| Variable | Default | Description |
| --- | --- | --- |
| `KERNDESK_COMPOSITOR` | `auto` | `auto` (Studio), `labwc`, or `hyprland` |
| `KERNDESK_DEFAULT_THEME` | `tokyo-night` | Initial Omarchy 4.6 theme for new users |
| `KERNDESK_IDLE_TIMEOUT_MINUTES` | `20` | Stop inactive user desktops after N minutes (`0` disables) |
| `KERNDESK_FRAMERATE` | `60` | Target Selkies frame rate (`15`–`120`) |
| `KERNDESK_VIDEO_CRF` | `22` | Video quality CRF (`10`–`40`; paint-over refines idle text to CRF 12) |

## Keyboard Shortcuts (Omarchy 4.6)

- `Super+Space` / `Ctrl+Alt+Space` — App Launcher (`fuzzel`)
- `Super+Return` / `Ctrl+Alt+Return` — Terminal (`foot`)
- `Super+Shift+F` / `Super+E` — File Manager (`folio`)
- `Super+Shift+B` — Browser (`chromium`)
- `Super+Shift+W` / `Ctrl+Alt+W` — Omawrite
- `Super+Shift+Q` / `Ctrl+Alt+C` — Omacalc
- `Super+Shift+N` — Neovim
- `Super+Shift+T` — System Monitor (`btop`)
- `Super+Q` / `Super+W` / `Alt+F4` — Close active window
- `Super+Left` / `Super+Right` / `Super+Up` — Tile left, right, or maximize
- `Super+1`..`4` — Switch workspaces

In Studio, Ctrl+Alt with F, B or Q opens Files, opens Chromium or closes the current window. On macOS, use Option for Alt. Fullscreen requests keyboard lock where supported. The browser or OS may reserve some shortcuts.

## AI Agents, Scoped API Tokens (`kdk_`), MCP & Rakazo Integration

The web form defaults to read access for 30 days. Copy the secret before closing the dialog. Logged-in Cloudron users can click **Session → API / MCP** to mint scoped `kdk_...` API tokens (stored as SHA-256 hashes in `/app/data/tokens.json` `0600`, strictly bound to that user's isolated `omaboxNNN` account and never able to mint new tokens).

### Token Scopes

| Scope | Permitted Operations |
| --- | --- |
| `read` | `GET /api/desktop/status`, `GET /api/desktop/themes`, `GET /api/desktop/files` (`list` & `read`), `POST /api/desktop/screenshot`, `GET /desktop/api/*`, and read-only MCP tools |
| `exec` | Everything in `read` plus `POST /api/desktop/{start,restart,stop,theme}`, `POST /api/desktop/exec` (JSON & streaming `application/x-ndjson`), `POST /api/desktop/files`, `POST /api/desktop/actions`, `WS /api/desktop/pty`, Selkies WebSocket proxy, and all MCP tools |
| `full` | Full user-scoped desktop & workspace automation |

Pass `Authorization: Bearer kdk_...` on any API, WebSocket, or `/mcp` request. You can also pass an optional `X-Kerndesk-Workspace: <slug>` header (`^[a-zA-Z0-9._-]{1,64}$`) to scope file paths and set the initial working directory for `exec` and `pty` to `~/Workspaces/<slug>` (auto-created inside your private home directory with symlink checks). A workspace header does not confine shell commands or grant a separate desktop.

### REST & WebSocket Automation Endpoints

- `GET /api/desktop/status` — Inspect desktop state, active compositor (`labwc` / `hyprland`), theme, and active client count.
- `POST /api/desktop/start` / `POST /api/desktop/stop` / `POST /api/desktop/restart` — Manage the Wayland desktop lifecycle.
- `POST /api/desktop/exec` — Run `{ argv?: string[], command?: string, cwd?: string, env?: Record<string, string>, timeoutMs?: number, autoStart?: boolean, stream?: boolean }` unprivileged as `omaboxNNN` with `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`, and `PULSE_SERVER`. Returns `{ stdout, stderr, code }` or streams `application/x-ndjson` (`{"type":"stdout"|"stderr"|"exit"}`) when `stream: true` or `Accept: application/x-ndjson`.
- `GET /api/desktop/files?path=...&mode=list|read&maxBytes=...` & `POST /api/desktop/files` (`{ path, content: "<base64>", executable?: boolean }`) — Confined file listing, reading, and atomic writing up to 16 MiB.
- `POST /api/desktop/screenshot` — Lossless Wayland PNG capture via `grim` returning `{ image: "<base64>", mimeType: "image/png", width, height, activeWindow? }`.
- `POST /api/desktop/actions` — Batch Wayland GUI automation (`pointer` move/click/double_click/down/up, `scroll`, `key` chords via `wtype`, `type`, `clipboard` via `wl-copy`, `open`, `launch`, `focus` via `wlrctl`, `wait`, up to 24 steps) with optional `observe: true` post-action screenshot.
- `WS /api/desktop/pty?cols=120&rows=36&cwd=...` — Interactive PTY login shell as `omaboxNNN` (supports raw stdin + JSON `{"type":"resize","cols":120,"rows":36}` control frames as well as `?framing=rakazo` `[kind:u8][len:u32be][payload]` binary framing).

### Streamable HTTP MCP Server (`/mcp`, Protocol `2025-03-26`)

Connect any MCP client (`POST /mcp`, `GET /mcp -> 405`, `DELETE /mcp -> 204`) to expose `kerndesk_status`, `kerndesk_start`, `kerndesk_stop`, `kerndesk_screenshot` (multi-part `{ type: "image", mimeType: "image/png" }` + metadata), `kerndesk_actions`, `kerndesk_exec`, `kerndesk_list_files`, `kerndesk_read_file`, and `kerndesk_write_file`:

```json
{
  "mcpServers": {
    "kerndesk": {
      "type": "http",
      "url": "https://kerndesk.example.com/mcp",
      "headers": {
        "Authorization": "Bearer kdk_YOUR_API_TOKEN"
      }
    }
  }
}
```

### Connecting `rakazo-cloudron`

Add your KernDesk URL and `kdk_...` token to `rakazo-cloudron`'s `/app/data/config.env` and restart Rakazo:

```dotenv
KERNDESK_URL=https://kerndesk.example.com
KERNDESK_API_TOKEN=kdk_YOUR_API_TOKEN
```

## Local Development

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run cloudron:verify
```

To test the full container locally on a `--read-only` rootfs (just like Cloudron):

```sh
docker build -t kerndesk:local .
docker run --rm --read-only \
  --tmpfs /run:rw,exec,size=512m \
  --tmpfs /tmp:rw,nosuid,size=512m \
  -v "$(pwd)/.local-data:/app/data" \
  -e KERNDESK_LOCAL=1 \
  -p 127.0.0.1:3000:3000 \
  kerndesk:local
```

## Documentation & Licensing

- [Architecture](docs/architecture.md)
- [Compatibility & verification](docs/compatibility.md)
- [Third-Party Licenses](THIRD-PARTY.md)
- License: [MIT](LICENSE)

## Documentation development

From the repository root, run `npm ci --prefix docs` and `npm run dev --prefix docs`. Use `npm run build --prefix docs` to verify links and build the static site for GitHub Pages.


### Verify the browser guest

Run the following against a disposable loopback instance built from this branch with an empty data directory and a local Chrome installation. The optional `--install` flag uses the public ARM64 package repositories and saves the installed apps to the test disk.

```sh
node test/vm-smoke.mjs http://127.0.0.1:3000/ --install
```

The check boots two clean browser contexts in sequence, verifies guest sudo, the native menu, window tiling, keyboard input and lease exclusion, then tests saved packages across a restart. Screenshots go to `managed-test-results/output/playwright`.
