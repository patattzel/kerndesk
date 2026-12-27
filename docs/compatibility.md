# KernDesk compatibility

## KernDesk 0.4.0

See [browser guest requirements](./guide/browser.md) for Omarchy 4.6.3, ARM64 and unkernel. The following checks refer to the Studio desktop.

The Cloudron image runs native x86_64 Arch Linux with Omarchy 4.6 packages from the rc channel. It requires Omarchy 4.6.3 or newer and pairs the [Selkies 2.3.2 server and dashboard](https://github.com/selkies-project/selkies/releases/tag/2.3.2). Both archives are pinned by SHA-256 in the Dockerfile.

### Desktop and browser

- **Auto** selects **Studio** (labwc with pixman), including on CPU-only servers. The preferred desktop in **Session** can differ from the actual compositor shown in the toolbar. **Studio · fallback** means experimental Hyprland exited early or was unavailable.
- The stream follows the browser viewport. With CSS scaling enabled, the client requests CSS pixels. Turn on HiDPI in the left sidebar for device pixels where available. A manual resolution overrides automatic sizing. After an upgrade, reload older tabs and check that manual sizing is off.
- Fullscreen asks the browser for keyboard lock. Browser and operating system shortcuts can still take priority. In Studio use Ctrl+Alt with Space for the launcher, Return for Foot, F for Folio, B for Chromium, W for Omawrite, C for Omacalc or Q to close a window. On a Mac use Option for Alt.
- Use the Omarchy menu or right-click the Studio desktop to find native apps. The image build checks that Folio, Omawrite, Omaview, Omacalc and Omacut are installed. The [README](./guide/apps.md#restore-a-launcher) describes how to restore an archived launcher.
- The container's Chromium wrapper uses `--no-sandbox` because the deployment does not assume access to unprivileged user namespaces. Use a locally sandboxed browser for untrusted sites. A Linux account isolates users but does not isolate the browser from files in its own home.

### Verification

The CI and release workflows start a read-only container with writable runtime directories and a disposable home. They check the gateway, Selkies Unix socket, inner Wayland socket, panels, terminal config, file chooser portal and live theme switch. [The browser test](https://github.com/patattzel/kerndesk/blob/main/test/desktop-smoke.mjs) compares the frame size to actual guest screenshots before and after resizing, checks the session dialog and cancellation, and checks the toolbar and catalog at 320 and 375 pixels. It adds all four shortcuts, reloads the page, checks each native Wayland window, and verifies that removing its shortcut leaves the window open. These are Chrome checks. They do not establish equivalent behaviour in Safari, Firefox or on physical touch devices.
