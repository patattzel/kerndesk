# Settings and updates

Open the Cloudron File Manager for KernDesk. Edit `/app/data/config.env` as plain `KEY=VALUE` lines. Save open documents before restarting the app to apply changes. A Cloudron app restart ends **all** active desktops.

## Defaults

```dotenv
KERNDESK_COMPOSITOR=auto
KERNDESK_DEFAULT_THEME=tokyo-night
KERNDESK_IDLE_TIMEOUT_MINUTES=20
KERNDESK_FRAMERATE=60
KERNDESK_VIDEO_CRF=22
```

| Setting | Meaning |
| --- | --- |
| Compositor | `auto` chooses Studio. Explicit values are `labwc` and `hyprland`. |
| Default theme | Initial choice for new users. Users can change their theme in Session. |
| Idle timeout | 0–1440 minutes. Zero disables automatic shutdown of idle desktops. |
| Frame rate | 15–120 frames per second. This is a target. CPU, connection and workload determine the result. |
| Video CRF | 10–40. Lower numbers favour quality and can increase bandwidth. |

On a CPU-constrained host, try Studio and 30 FPS first. Compare typing and window movement before changing the resolution or video quality.

## Upgrade through Cloudron

1. Ask users to save their work. Check the [release notes](https://github.com/patattzel/kerndesk/releases).
2. Open the app's **Updates** page and check for updates. Verify the offered version.
3. Apply the update. When the app returns to **Running**, reload open tabs so they get the new web client.
4. Check the desktop size, open a saved file and test a terminal command. Confirm the active desktop and theme in the toolbar.

## Persistent data

Cloudron backs up `/app/data`. This includes private homes, the account mapping and hashed API tokens. Temporary files under `/tmp` and unsaved windows are outside this persistent storage. Keep backups private and use Cloudron's restore process to recover the app as a unit.

## Upgrading from 0.3.0

KernDesk compares five labwc and Waybar configuration files with their stock checksums. Edited and intentionally removed files stay as you left them. This can preserve an old menu or dock. Compare your configuration with `/usr/share/kerndesk/skel/.config/` before merging changes manually.

Unmodified duplicate launchers and web shortcuts move to a [per-user archive](./apps.md#restore-a-launcher).

## Upgrading from 0.3.1

Version 0.3.2 updates the two unmodified Waybar configurations. It also recognises the original Activity Monitor shortcut from older Omarchy profiles. The launcher keeps btop++ and Foot, and hides the extra terminal modes, boot repair, printing, CMake GUI and user service controls. Installed binaries and custom launchers stay available.
