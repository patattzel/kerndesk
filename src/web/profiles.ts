import openboxScript from "../guest/desktop.sh?raw";
import hyprlandScript from "../guest/hyprland.sh?raw";

export type DesktopProfile = {
  id: string;
  image: string;
  packageRoutes: Record<string, string>;
  desktopScript: string;
  name: string;
  readyMessage: string;
  graphicsProbe: string[];
};

const debian = {
  image: "/distros/debian.erofs",
  packageRoutes: { "packages.kerndesk.test": "/packages/debian" },
};

export const openbox: DesktopProfile = {
  ...debian,
  id: "debian",
  name: "Xorg and Openbox",
  desktopScript: openboxScript,
  readyMessage: "KernDesk Xorg display is ready",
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
  graphicsProbe: ["-c", hyprlandScript, "kerndesk", "--probe"],
};
