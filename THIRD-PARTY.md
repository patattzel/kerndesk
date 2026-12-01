# Third-party software

KernDesk adapts the DOM-to-Linux keyboard/mouse mapping and layout detection
(`src/web/desktop-keys.ts`), the SSRF-safe Wisp v1 TCP/UDP relay
(`src/server/safe-wisp.ts`), and the WebSocket framebuffer streaming protocol
(`src/server/desktop-ws.ts`) from
[Kernbox](https://github.com/patattzel/kernbox/tree/5f04c14864b2fbd3a06836f68c0b7adf6a6b20d0).
The Kernbox MIT copyright and permission notice are retained in [LICENSE](LICENSE).

The browser bundles [Unkernel 0.3.0-261130-3ef745b](https://github.com/pithings/unkernel/releases/tag/v0.3.0-261130-3ef745b).
Its JavaScript SDK is MIT. The package also carries the GPL-licensed Linux
kernel, BusyBox and other components, with their applicable terms listed in the
[upstream notices](docs/unkernel-third-party.md). The exact corresponding source
and build recipes are in the [Unkernel revision](https://github.com/pithings/unkernel/tree/3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56).
Package license texts ship with the npm dependency.

The Debian 13 ARM64 EROFS image comes from the same Unkernel release. Its
recipe is under `guest/distro/debian/` in that revision. Individual binary
packages retain their licenses under `/usr/share/doc/<package>/copyright`;
their corresponding source packages are available from the Debian archive.
APT validates signed repository metadata and downloads desktop packages in
the guest at first boot. Review the applicable redistribution obligations and
make the exact corresponding sources available before publishing an image.

The optional Omarchy image is built from binary packages published by
Arch Linux ARM and Omarchy. The lock records each package filename and
SHA-256. Package license files are retained under `/usr/share/licenses`.
Arch Linux ARM's recipes are maintained in [Arch Linux ARM PKGBUILDs](https://github.com/archlinuxarm/PKGBUILDs).
Omarchy's application and default configuration come from its signed
4.5.0-3 packages under the MIT license. Review the artwork and any other
third-party package terms and provide exact corresponding sources before
redistributing the combined guest image.
[Omarchy source and license](https://github.com/omacom/omarchy)
