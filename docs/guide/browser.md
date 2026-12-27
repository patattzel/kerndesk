# Run Omarchy in the browser

Choose **Omarchy in the browser** after signing in. From Studio, open **Session → Open Omarchy in browser**. The first boot can download several hundred megabytes. Chrome can reuse read-only Linux image blocks until the image changes or the browser clears them. Your personal disk is excluded from this HTTP cache. Keep the tab open until Foot appears. The terminal is usable while the menu loads. The Omarchy button becomes available when the shell responds. Use **Session details** in the top bar to see progress.

This desktop runs an ARM64 Arch Linux guest with Hyprland on your device. It uses four virtual CPUs when the browser reports at least eight logical processors, otherwise two and 1536 MiB of guest RAM, plus memory for graphics and disk changes. Use a recent desktop Chrome with WebGL 2, WebAssembly JSPI, IndexedDB and cross-origin isolation over HTTPS. If the browser cannot start the guest, select **Studio**. Studio streams a desktop from the server and works with the agent API.

![Two tiled Foot terminals under the Omarchy bar in Chrome](/browser-vm.png)

On a new image, up to four requests at a time prepare blocks shared by several recorded boots. **MiB prepared** includes blocks served from the browser cache. The total needed depends on what Linux loads. On a metered connection, enable Data Saver if your browser supports it. KernDesk skips speculative reads when the browser reports Save-Data or remembers a successful menu start for this image. A failed prefetch leaves normal on-demand loading available. Only the versioned, read-only system image is eligible.

## Try the desktop

Click inside the desktop before typing. On a Mac use Option for Alt.

| Action | Shortcut |
| --- | --- |
| Open the Omarchy menu | Ctrl + Alt + Space |
| Search installed applications | Ctrl + Alt + D |
| Start Foot | Ctrl + Alt + Enter |
| Close the focused window | Ctrl + Alt + Q |
| Return focus to the toolbar | Ctrl + Esc |
| Paste text into the guest | Command + V on macOS, Ctrl + Shift + V elsewhere |

The toolbar also opens the menu and terminal when the host reserves a shortcut. **Fullscreen** requests keyboard lock on supported browsers.

## Use sudo

Run these checks in Foot.

```sh
uname -m
id -u
sudo -n id -u
pacman -Q omarchy hyprland quickshell
```

Expect `aarch64`, then user ID `1000` and guest administrator ID `0`. The administrator controls this virtual disk. It has no administrative access to Studio, the app container or the Cloudron host.

Open **Apps** to install packages from the Omarchy ARM64 repository. After installation, choose **Open**. You can also manage software with pacman. Check space with `df -h /data`. Only install packages you trust. Applications that need physical devices or system services may fail. The guest uses a lightweight init, a virtual graphics device and a virtual seat.

## Save and return

1. Save open documents in their applications.
2. Choose **Save** and wait for the timestamp. The browser also attempts a save every 90 seconds and when the tab is hidden.
3. Choose **Studio** to shut Linux down, save the disk and switch to your server desktop. To reopen the guest, use the Session menu.

Only one tab or device can write a given account's guest disk at a time. If you closed a tab unexpectedly, allow up to 90 seconds for the lock to expire. A successful save preserves disk contents. Running windows and unsaved application buffers end with the tab. Studio and the browser guest have separate home directories.

A failed save leaves the previous disk in place. Keep the tab open, check the network and available space and retry. A single save is limited to 512 MiB of changed blocks. Save between large installations.

## Administrator notes

The gateway serves authenticated byte ranges from a read-only EROFS image and a sparse 4 GiB disk per user under `/app/data/browser/accounts/`. Include this directory in Cloudron storage planning. Staging a save may temporarily need another copy of the allocated blocks. The browser stores a working copy of changes in IndexedDB. Use a private device and a separate browser profile on shared machines.

The guest can access public web servers over TCP ports 80 and 443 via a session-bound Wisp relay. DNS uses selected public resolvers. Private network addresses and inbound connections are unavailable. Guest traffic leaves through the Cloudron host. Limit app access to trusted users.

For local development, build the Docker target `omarchy-image` with a local output directory. Set `KERNDESK_GUEST_IMAGE` to the absolute path of `omarchy-4.6.3.erofs`, build the web client and run the gateway with `KERNDESK_LOCAL=1` on loopback only. Never place the image in the public web directory.
