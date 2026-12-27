# Sessions and display

## Choose a desktop

Open **Session → Preferred desktop**. Save your work before confirming a switch. Changing the compositor replaces the session and closes its windows.

| Preference | What happens |
| --- | --- |
| Auto | Starts Studio. A good first choice on a CPU-only server. |
| Studio (labwc) | Uses labwc with software rendering, Waybar and the Studio shortcuts. |
| Hyprland (experimental) | Tries Hyprland. If startup fails, KernDesk can fall back to Studio. |

**Studio · fallback** means your preference is still Hyprland, while the current desktop runs labwc. Choose Studio if you want to skip the Hyprland attempt on future starts.

## Fit the browser

Drag a corner of your browser window. Give the stream a moment to adapt. The KernDesk toolbar takes up part of the available height. Use **▲** to hide it and the tab at the top to bring it back. **Fullscreen** also asks the browser to forward reserved keys where supported.

Use the left sidebar to adjust display settings. A fixed resolution overrides automatic sizing. HiDPI can make text sharper at the cost of encoding more pixels.

## Change the theme

Open **Session → Theme** and choose a colour scheme. The toolbar and desktop change together. Some applications read colours when they open, so reopen an app if it keeps its previous palette.

## Leave or stop

| Action | Windows and files |
| --- | --- |
| Close the tab | A running desktop remains available until the idle timeout. |
| Reopen the app | Reconnect to the active session or start a fresh one with the same home. |
| Stop | Close the running applications and release the desktop. |
| Restart | Close applications and launch a new desktop. |

The idle timer defaults to 20 minutes without connected clients. Save documents under your home folder. Open windows and unsaved edits aren't part of the files Cloudron backs up.
