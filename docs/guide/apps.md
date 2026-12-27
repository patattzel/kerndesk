# Omarchy apps

In Studio, right-click the wallpaper for the desktop menu. To search by name, open **App Launcher** or press **Ctrl+Alt+Space**. The names in the search results can differ from the package names.

![Studio menu for launching native applications](/apps.jpg)

## App catalog

Open **Apps** in the KernDesk toolbar while your desktop is running. If you hid the toolbar, click the **KernDesk** tab at the top of the screen.

![Hype and OmaCharts added, with OmaFeed and OmaDesign available in the app catalog](/catalog.png)

1. Choose **Add** next to an app. Its shortcut appears only in your launcher.
2. Click **Open** to use it now. Next time, press **Ctrl+Alt+Space** in Studio and search for the app. Reopen the launcher if it was already on screen.
3. To hide the shortcut again, choose **Apps → Remove**. Documents, settings and open windows stay in place. Use **Add** to bring it back.

| App | Try it |
| --- | --- |
| [Hype](https://github.com/omacom/hype) | Create a presentation from Markdown and preview your slides. |
| [OmaCharts](https://github.com/jorgemanrubia/omacharts) | Pick a market symbol and change the chart interval. |
| [OmaFeed](https://github.com/pch/omafeed) | Add an RSS feed you trust and browse its headlines. |
| [OmaDesign](https://github.com/michaelmonetized/omadesign) | Start a small canvas and try drawing. Large canvases can be slow with software rendering. |

In Studio 0.4.0, OmaFeed uses a GTK article reader.

::: warning Reading articles in OmaFeed on 0.3.4
OmaFeed can fetch feeds and show headlines, then quit when you select an article. This happens on hosts that block the nested namespaces required by WebKit. Use a local feed reader for articles on affected hosts. Keep the browser sandbox and Cloudron security settings enabled.
:::

These native apps ship in the Cloudron image. The catalog changes shortcuts in your home directory. It needs no downloads, administrator password or restart. Anyone with a desktop account can still run the installed binaries from a terminal. Hiding a shortcut does not restrict access.

**Custom shortcut** means a file already uses that name in `~/.local/share/applications/`. KernDesk leaves it alone. Rename your custom file if you want to use the managed shortcut, then reopen **Apps**.

## Everyday tools

| Tool | Where to start |
| --- | --- |
| **Folio** | Open **Files** in the dock. Browse your home and double-click a folder. |
| **Omawrite** | Choose **Markdown** in the menu or **Notes** in the dock. Save a draft as a `.md` file. |
| **Omaview** | Choose **Media Viewer**. Open an image, song, video or folder. Press Tab to hide the controls. |
| **Omacut** | Choose **Trim Video**. Open a clip and set the section you want to keep. [Try the example cut](./recipes.md#trim-a-video-in-omacut). |
| **Omacalc** | Choose **Calculator**, type `42-5` and press Enter. The result is 37. |

## Developer tools

Foot is the terminal. Its default prompt shows the current folder, such as `~ ❯` or `Projects ❯`. Type `pwd` for the full path or `whoami` for your Linux username. Use `nvim` for a text editor, `btop` for process monitoring or `lazygit` inside a Git checkout. Launch Chromium from the dock to view trusted pages.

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

Yes, a maintainer can add a compatible package to the Cloudron image. The Omarchy button in Studio launches installed apps. The [upstream package installer](https://github.com/omacom/omarchy/blob/v4.6.3/bin/omarchy-pkg-install) runs `sudo pacman`. [Omarchy in the browser](./browser.md) supports sudo and package installation. Studio uses a read-only system filesystem and ordinary desktop accounts, so this installer is unavailable inside a running session.

| What you need | How to add it |
| --- | --- |
| A catalog app | Choose **Apps → Add** in the KernDesk toolbar. |
| A standard app | Open the launcher and search by its display name. Check **Media Viewer** for Omaview or **Write** for Omawrite. |
| A favourite website | Bookmark its URL in a browser. A web shortcut opens a site and does not install a Linux package. |
| Another native Omarchy app | Ask the maintainer to include its package in the next image. All desktop accounts get the app after the Cloudron update. |

### For image maintainers

1. Verify the package source, licence and dependencies for x86_64. Check whether it needs a GPU, host devices, elevated privileges or a system service.
2. Include the package in the installation step of the [Dockerfile](https://github.com/patattzel/kerndesk/blob/main/Dockerfile). For catalog apps, update `scripts/catalog.sha256`, the wrapper allowlist, the desktop entry and `src/server/catalog-data.ts`. Keep the original licence files.
3. Start the app as a normal user in the read-only test container. Try a real task, check that files under Home survive a restart and confirm the launcher still works.
4. Publish the tested image through the release workflow and update through Cloudron. Keep the existing user permissions and container restrictions.
