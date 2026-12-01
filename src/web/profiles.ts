import openboxScript from "../guest/desktop.sh?raw";
import hyprlandScript from "../guest/hyprland.sh?raw";
import omarchyScript from "../guest/omarchy/desktop.sh?raw";

export type DesktopProfile = {
  id: string;
  image: string;
  missingImageMessage?: string;
  legacyImage?: string;
  distribution: string;
  prepareMessage: string;
  packageRoutes: Record<string, string>;
  desktopScript: string;
  name: string;
  readyMessage: string;
  shutdownTimeoutMs: number;
  graphicsProbe: string[];
};

const debian = {
  image: "/distros/debian.erofs",
  distribution: "Debian ARM64",
  prepareMessage: "Preparing the Debian desktop. The first boot installs packages…",
  packageRoutes: { "packages.kerndesk.test": "/packages/debian" },
};

export const openbox: DesktopProfile = {
  ...debian,
  id: "debian",
  name: "Xorg and Openbox",
  desktopScript: openboxScript,
  readyMessage: "KernDesk Xorg display is ready",
  shutdownTimeoutMs: 20_000,
  graphicsProbe: ["-c", `uname -m
ls /dev/dri
eglinfo -B -p gbm 2>&1 | grep -E 'GBM platform|EGL vendor string|OpenGL ES profile renderer|eglinfo:' | head -6
DISPLAY=:0 glxinfo -B | grep -E 'OpenGL renderer string|OpenGL version string'
grep 'glamor X acceleration' /var/log/Xorg.0.log`],
};

export const hyprland: DesktopProfile = {
  ...debian,
  id: "debian-hyprland",
  name: "Hyprland · experimental",
  desktopScript: hyprlandScript,
  readyMessage: "KernDesk Hyprland display is ready",
  // Debian can wait 30 seconds for seatd's runlevel stop before ext4 is flushed.
  shutdownTimeoutMs: 60_000,
  graphicsProbe: ["-c", hyprlandScript, "kerndesk", "--probe"],
};

export const omarchy: DesktopProfile = {
  id: "arch-omarchy",
  image: "/distros/omarchy-4.5.0-3-desktop.erofs",
  legacyImage: "/distros/omarchy-4.5.0-3.erofs",
  missingImageMessage: "The Omarchy image is missing. Build or install it using the KernDesk README.",
  distribution: "Arch Linux ARM",
  name: "Omarchy 4.5 · experimental",
  prepareMessage: "Checking the installed Omarchy packages…",
  packageRoutes: {},
  desktopScript: omarchyScript,
  readyMessage: "KernDesk Omarchy display is ready",
  shutdownTimeoutMs: 30_000,
  graphicsProbe: ["-c", omarchyScript, "kerndesk", "--probe"],
};
