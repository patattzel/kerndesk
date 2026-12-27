# FAQ and troubleshooting

## Why is the desktop small? {#small-desktop}

Reload the tab after upgrading. In the left Selkies sidebar, check the display settings and switch off manual sizing. Return browser zoom to 100%. Try [checking the Wayland mode](./recipes.md#check-a-blurry-or-small-desktop) before and after resizing. HiDPI can produce more device pixels than CSS pixels.

## Why does the toolbar say Studio · fallback?

Your preferred desktop is Hyprland, but it couldn't start in this environment. The session is running Studio. Keep working or save open files and select **Session → Preferred desktop → Studio (labwc)**.

## Why does Studio wait before showing the desktop?

The stream server can be ready while Wayland is still starting. KernDesk waits for a response from the inner compositor before attaching the display. If labwc exits with status 135 in its first 15 seconds while Selkies is alive, KernDesk tries once more. A repeated failure stops the session. Administrators can check the Cloudron log for the retry and shared memory usage. If only the picture is stuck, try [reconnecting the display](./desktop.md#move-or-reconnect-the-studio-display).

## Why is my shortcut opening a browser tab?

Click inside the desktop to focus it. Try the [Ctrl+Alt shortcuts](./shortcuts.md), or use the desktop context menu. The browser and operating system reserve some key combinations even in fullscreen.

## Where did my app go?

Search by the launcher name, such as **Write** or **Media Viewer**. Check the desktop context menu. To bring back a stock web link, [restore the launcher](./apps.md#restore-a-launcher). The migration leaves customised menu files in place.

## Can I use sudo to install an Omarchy package?

Yes. Choose [Omarchy in the browser](./browser.md) in KernDesk 0.4.0. Guest administrator rights apply only inside that VM.

Studio runs a native desktop under your Linux account. All desktop users share the same read-only system image. Use **Apps** to manage your [personal launcher](./apps.md#app-catalog). A maintainer can add other packages when building a new image.

In [KernDesk 0.1.4](https://github.com/patattzel/kerndesk/tree/v0.1.4), the browser ran a separate ARM64 Linux guest through unkernel. Administrator privileges there applied inside the guest. KernDesk switched to native x86_64 sessions in 0.2.0.

## Why did my windows disappear?

Closing the last connection starts the idle period. The default is 20 minutes. An app update, restart or explicit stop can also end a session. Reopen saved files from Home. See [idle settings](./configuration.md#defaults).

## Why does MCP show only four tools?

A read token exposes four tools. For clicks, commands or writing files, review the [permission table](./api-and-mcp.md#tool-permissions) before issuing an exec token. For HTTP 401, check the server URL, token expiry and Authorization header. For HTTP 403, check the requested operation and scope. Opening `/mcp` in a browser sends GET. An authenticated GET can return 405 because tools use POST.

## Why can’t Omaview or Omacut open the file chooser?

In the **browser guest** on 0.4.1, an app can start but report that the XDG desktop portal file chooser is unavailable. The session bus needs the desktop user's environment. Open `~/.config/hypr/autostart.lua` in the guest. Keep existing entries. If the following line is missing, add it once.

```lua
o.exec_on_start("dbus-update-activation-environment HOME XDG_RUNTIME_DIR GDK_BACKEND GSK_RENDERER GTK_A11Y")
```

Save the file and your open documents, choose **Save**, then **Studio**. Reopen Omarchy and select the play icon in Media Viewer or **Open a video** in Omacut. The Folio chooser should open in Pictures or Videos. This applies to the guest profile and requires no sudo. Remove just the added line to undo it. Studio uses a separate desktop session.

## Why does Chromium ask to unlock a keyring?

Starting Studio Chromium without arguments opens a guest window with a separate runtime profile. Guest browsing history and sign-ins are temporary. Your saved profile stays in your home folder. Run `KERNDESK_CHROMIUM_PROFILE=persistent chromium` in Foot to open it. Explicit arguments such as a URL also use the regular profile.

The keyring prompt can also appear in a guest window. Cloudron sign-in does not unlock the Linux keyring. If you just want a new tab, select **Cancel** or press Escape. The prompt may appear twice. Saved secrets remain locked. Keep the keyring protected. Use your local browser for sensitive or untrusted sites.

## Why does btop close immediately?

On affected releases, running `btop` from Foot can show `Operation not permitted`. Upgrade to 0.3.3. Its system monitor runs with normal user permissions. Some system metrics may be unavailable inside the container. There is no need to grant the container more privileges.

## Why does btop say the terminal is too small?

The default btop layout needs at least 80 columns and 24 rows. Maximise Foot or add `initial-window-size-chars=90x25` under `[main]` in `~/.config/foot/foot.ini`. Replace an existing size setting instead of adding a duplicate. Reopen btop from the launcher to check the result.

## Why does LazyVim show a theme error?

Older profiles can have a broken `theme.lua` link pointing into `/etc/skel`. Version 0.3.3 repairs that exact link when the selected Omarchy theme includes `neovim.lua`. Reopen Neovim to load the theme. Custom links and files remain yours to manage.

## What should I include in a bug report?

Include the KernDesk version, browser, operating system, current compositor, viewport size and steps to reproduce. For display issues include the current mode from `wlr-randr`. Remove private URLs, usernames, file contents, cookies and tokens before [opening an issue](https://github.com/patattzel/kerndesk/issues).
