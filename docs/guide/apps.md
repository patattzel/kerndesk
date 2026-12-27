# Omarchy apps

In Studio, right-click the wallpaper for the desktop menu. To search by name, open **App Launcher** or press **Ctrl+Alt+Space**. The names in the search results can differ from the package names.

![Studio menu for launching native applications](/apps.jpg)

## Everyday tools

| Tool | Where to start |
| --- | --- |
| **Folio** | Open **Files** in the dock. Browse your home and double-click a folder. |
| **Omawrite** | Choose **Markdown** in the menu or **Notes** in the dock. Save a draft as a `.md` file. |
| **Omaview** | Choose **Media Viewer**. Open an image, song, video or folder. Press Tab to hide the controls. |
| **Omacut** | Choose **Trim Video**. Open a clip and set the section you want to keep. [Try the example cut](./recipes.md#trim-a-video-in-omacut). |
| **Omacalc** | Choose **Calculator**, type `42-5` and press Enter. The result is 37. |

## Developer tools

Foot is the terminal. Use `nvim` for a text editor, `btop` for process monitoring or `lazygit` inside a Git checkout. Launch Chromium from the dock to view trusted pages.

::: warning Browser isolation
The bundled Chromium wrapper runs with `--no-sandbox`. Use your locally sandboxed browser for untrusted websites. The remote browser runs with the permissions of your Linux account.
:::

## Restore a launcher

During the first login on 0.3.1, KernDesk archives unmodified stock web links and duplicate shortcuts. Custom entries stay in place. List the archive in Foot.

```sh
ls "$HOME/.local/share/kerndesk/stock-launchers"
```

To restore one shortcut, replace `YouTube.desktop` with an entry from that list. The interactive copy asks before replacing an existing file.

```sh
cp -i "$HOME/.local/share/kerndesk/stock-launchers/YouTube.desktop" \
  "$HOME/.local/share/applications/"
```

Reopen the launcher. Restored entries survive subsequent sign-ins.
