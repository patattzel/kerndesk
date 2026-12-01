# KernDesk

KernDesk is a persistent Linux desktop that runs in the browser. Unkernel runs
the Linux kernel as WebAssembly in a browser worker and executes ARM64 guest
applications locally. The default Debian 13 desktop uses Xorg and Openbox.
An experimental Hyprland profile starts a Wayland desktop with Foot. Both use
Mesa and VirtIO-GPU through the browser's WebGL2 renderer.

## Run locally

Use Node.js 24+ and an up-to-date Chromium or Edge browser with WebAssembly JSPI,
WebGL2 and Web Locks. Access the app over localhost or HTTPS.

```sh
npm ci
npm run fetch:distro
npm run build
KERNDESK_LOCAL=1 npm start
```

Open <http://localhost:3000>, choose a **Desktop** profile, and select **Start
desktop**. Each profile installs its own Debian packages on first boot, which
can take several minutes. **Terminal** opens a guest shell and the startup log.
**Check graphics** reports DRM and EGL, plus Xorg acceleration or Wayland
outputs and input devices for the selected profile. Click the display to send
keys to Linux. Press **Ctrl+Esc** to return focus to the browser controls.

Each desktop profile has its own ext4 disk in OPFS or IndexedDB. Its files
are tied to your browser profile, app origin and sign-in identity. Select **Shut down** before closing the tab
so Linux can flush writes. Use a single tab per desktop. Browser storage
eviction, site data deletion and changing app origins can make the disk
unavailable.

For frontend development, run `npm run dev` after fetching the distro. The Vite
server offers a local profile and binds to loopback by default.

## Cloudron

The repository includes a Dockerfile and Cloudron manifest for a custom install
on Cloudron 10 or later. With the Cloudron CLI configured for your instance:

```sh
cloudron build --set-repository ghcr.io/<owner>/kerndesk
cloudron install --location kerndesk.example.com
```

The container expects the Cloudron OIDC addon. It serves signed Debian
packages, the guest image and the frontend. Browser disks remain on each
device. See the architecture for the proposed Cloudron backup flow and the
release requirements for a Community App listing. [Architecture](docs/architecture.md)

## Verify

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run test:browser
```

The Chromium tests boot both desktop profiles from fresh disks, install
Debian packages, exercise the GPU display and guest input, and check that
guest files survive shutdown and reload.

- [Compatibility results and reproduction](docs/compatibility.md)
- [Roadmap](ROADMAP.md)
- [Third-party notices and corresponding sources](THIRD-PARTY.md)
