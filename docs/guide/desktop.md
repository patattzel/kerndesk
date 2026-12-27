# Sessions and display

## Choose a desktop

Open **Session → Preferred desktop**. Save your work before confirming a switch. Changing the compositor replaces the session and closes its windows.

| Preference | What happens |
| --- | --- |
| Auto | Starts Studio. A good first choice on a CPU-only server. |
| Studio (labwc) | Uses labwc with software rendering, Waybar and the Studio shortcuts. |
| Hyprland (experimental) | Tries Hyprland. If startup fails, KernDesk can fall back to Studio. |

**Studio · fallback** means your preference is still Hyprland, while the current desktop runs labwc. Choose Studio if you want to skip the Hyprland attempt on future starts.

## Move or reconnect the Studio display

Open Studio in a second tab. The first keeps control until you select **Use Studio here** in the new tab. You can switch back the same way. Bringing a waiting tab to the front keeps it on standby. This coordination uses Web Locks in the same browser profile. KernDesk also checks for an existing display on the server when opening Studio from another device. Simultaneous connections from separate browsers can still race.

If the screen is black or frozen, choose **Session → Reconnect display**. This refreshes the stream and keeps your applications open. Use **Restart** only after saving your work. The [browser guest](./browser.md) has a separate single-writer disk lock.

## Fit the browser

Drag a corner of your browser window. Give the stream a moment to adapt. The KernDesk toolbar takes up part of the available height. Use **▲** to hide it and the tab at the top to bring it back. **Fullscreen** also asks the browser to forward reserved keys where supported.

Use the left sidebar to adjust display settings. A fixed resolution overrides automatic sizing. HiDPI can make text sharper at the cost of encoding more pixels.

## Change the theme

Open **Session → Theme** and choose a colour scheme. The toolbar and desktop change together. With 0.3.1, save your work and upgrade to 0.3.2 before switching themes. Version 0.3.1 can close apps launched from the dock. Version 0.3.2 lets Waybar watch the colour stylesheet and keeps those apps running.

If you customised the dock or panel configuration and it keeps the old colours, add `"reload_style_on_change": true` to the top-level object in the corresponding `~/.config/waybar/dock.jsonc` or `config.jsonc`. Save your work before restarting the session to apply the configuration. Some applications read colours when they open, so reopen an app if it keeps its previous palette.

## Leave or stop

| Action | Windows and files |
| --- | --- |
| Close the tab | A running desktop remains available until the idle timeout. |
| Reopen the app | Reconnect to the active session or start a fresh one with the same home. |
| Stop | Close the running applications and release the desktop. |
| Restart | Close applications and launch a new desktop. |

The idle timer defaults to 20 minutes without connected clients. Save documents under your home folder. Open windows and unsaved edits aren't part of the files Cloudron backs up.
