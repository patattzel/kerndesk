# Third-Party Notices

KernDesk builds on and packages open-source software from the following projects:

- **unkernel** — [upstream sources](https://github.com/pithings/unkernel/tree/8c60aa6), GPL-2.0-or-later kernel and MIT SDK. See [bundled notices](docs/unkernel-third-party.md).
- **Kernbox** — Wisp relay adapted from [Kernbox](https://github.com/patattzel/kernbox/tree/5f04c14), MIT, copyright 2026 Kernbox Contributors.
- **Selkies, pixelflux & pcmflux** — Mozilla Public License 2.0 (MPL-2.0)  
  <https://github.com/selkies-project/selkies>
- **LinuxServer.io `baseimage-selkies` (Arch Linux)** — GPL-3.0 / Apache-2.0 / MIT  
  <https://github.com/linuxserver/docker-baseimage-selkies>
- **Omarchy** — MIT License  
  <https://github.com/basecamp/omarchy>
- **OpenCharly `layer-omarchy-base` (packaging reference)** — MIT License  
  <https://github.com/opencharly/layer-omarchy-base>
- **Arch Linux & Wayland desktop stack** (`hyprland`, `quickshell`, `labwc`, `waybar`, `swaybg`, `fuzzel`, `foot`, `mako`, `chromium`, `neovim`, `btop`, `nodejs`) — respective upstream open-source licenses.
- **Node.js runtime packages** (`express`, `jose`, `openid-client`) — MIT License.

### Optional app launchers

The image includes these Omarchy packages and their original icons. The package licence files are in `/usr/share/licenses/<package>/`.

- [Hype](https://github.com/omacom/hype) (`hype`) — MIT
- [OmaCharts](https://github.com/jorgemanrubia/omacharts) (`omacharts`) — MIT
- [OmaFeed](https://github.com/pch/omafeed) (`omafeed`) — MIT
- [OmaDesign](https://github.com/michaelmonetized/omadesign) (`omadesign-bin`) — MIT and CDDL-1.0. Additional notices and LibRaw sources ship in `/usr/share/omadesign/licenses/`.

The local [OmaFeed v0.3.2](https://github.com/pch/omafeed/tree/v0.3.2) reader patch uses upstream's native text formatter in GTK. Its [MIT licence](scripts/omafeed-LICENSE) also applies to the upstream portions in the patch.
