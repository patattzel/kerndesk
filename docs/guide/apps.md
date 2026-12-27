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

## Can I install more Omarchy apps?

Yes, a maintainer can add a compatible package to the Cloudron image. The Omarchy button in Studio launches installed apps. The [upstream package installer](https://github.com/omacom/omarchy/blob/v4.6.3/bin/omarchy-pkg-install) runs `sudo pacman`. KernDesk uses a read-only system filesystem and ordinary desktop accounts, so this installer is unavailable inside a running session.

| What you need | How to add it |
| --- | --- |
| An app already in the image | Open the launcher and search by its display name. Check **Media Viewer** for Omaview or **Write** for Omawrite. |
| A favourite website | Bookmark its URL in a browser. A web shortcut opens a site and does not install a Linux package. |
| Another native Omarchy app | Ask the maintainer to include its package in the next image. All desktop accounts get the app after the Cloudron update. |

For example, [Hype](https://github.com/omacom/hype) is a candidate for editing Markdown presentations. It is not bundled in 0.3.3. Availability in the Omarchy package repository alone does not establish compatibility with this container.

### For image maintainers

1. Verify the package source, licence and dependencies for x86_64. Check whether it needs a GPU, host devices, elevated privileges or a system service.
2. Include the package in the installation step of the [Dockerfile](https://github.com/patattzel/kerndesk/blob/main/Dockerfile). Check the executable and its desktop entry in the image.
3. Start the app as a normal user in the read-only test container. Try a real task, check that files under Home survive a restart and confirm the launcher still works.
4. Publish the tested image through the release workflow and update through Cloudron. Keep the existing user permissions and container restrictions.
