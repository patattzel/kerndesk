import type { AudioOut, KernelHandle } from "unkernel/web";
import {
  attachHostedDisplay,
  CloudOverlaySyncer,
  DesktopConnection,
  type HostedDisplayHandle,
  type OmarchyAppAction,
  type Runtime,
} from "./cloud-desktop.js";
import {
  DESKTOP_KEYBOARD_LAYOUTS,
  detectKeyboardLayout,
  isValidKeyboardLayout,
  layoutSpec,
  type DesktopKeyboardLayout,
} from "./desktop-keys.js";
import {
  attachDisplay,
  LINUX_KEY,
  lockFullscreenKeys,
  sendKeyChord,
  unlockFullscreenKeys,
  type SuperAliasMode,
} from "./display.js";
import { boot, browserHasJspi, jspiHelpMessage, type Session } from "./guest.js";
import { hyprland, omarchy, openbox, type DesktopProfile } from "./profiles.js";
import { createTerminal } from "./terminal.js";
import "./styles.css";

const THEME_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const profileSelect = element<HTMLSelectElement>("desktop-profile");
const startBtn = element<HTMLButtonElement>("start");
const splashStartBtn = element<HTMLButtonElement>("splash-start");
const reconnectBtn = element<HTMLButtonElement>("reconnect");
const warmReconnectBtn = element<HTMLButtonElement>("warm-reconnect-btn");
const stopBtn = element<HTMLButtonElement>("stop");
const probeBtn = element<HTMLButtonElement>("probe");
const toggleBtn = element<HTMLButtonElement>("terminal-toggle");
const panel = element("terminal-panel");
const canvas = element<HTMLCanvasElement>("canvas");
const stage = element("display");
const dropOverlay = element("drop-overlay");
const stageIdle = element("stage-idle");
const statusEl = element("status");
const displayMessage = element("display-message");
const modePill = element("mode-pill");
const themeSelect = element<HTMLSelectElement>("theme-select");
const wallpaperBtn = element<HTMLButtonElement>("btn-wallpaper");
const resolutionSelect = element<HTMLSelectElement>("resolution-select");
const kbdSelect = element<HTMLSelectElement>("kbd-select");
const syncBtn = element<HTMLButtonElement>("btn-sync");
const uploadBtn = element<HTMLButtonElement>("btn-upload");
const uploadInput = element<HTMLInputElement>("file-upload-input");
const fxBtn = element<HTMLButtonElement>("btn-fx");
const shortcutsBtn = element<HTMLButtonElement>("btn-shortcuts");
const pasteBtn = element<HTMLButtonElement>("btn-paste");
const copyBtn = element<HTMLButtonElement>("btn-copy");
const audioBtn = element<HTMLButtonElement>("btn-audio");
const releaseBtn = element<HTMLButtonElement>("btn-release");
const fullscreenBtn = element<HTMLButtonElement>("btn-fullscreen");
const floatingDockZone = element("floating-dock-zone");
const floatingDock = element("omarchy-dock");
const dockSuperBtn = element<HTMLButtonElement>("dock-super");
const dockShortcutsBtn = element<HTMLButtonElement>("dock-shortcuts");
const dockFullscreenBtn = element<HTMLButtonElement>("dock-fullscreen");
const dockAutohideBtn = element<HTMLButtonElement>("dock-autohide");
const shortcutsPopover = element("shortcuts-popover");
const spCloseBtn = element<HTMLButtonElement>("sp-close");
const superAliasSelect = element<HTMLSelectElement>("super-alias-select");
const spFullscreenBtn = element<HTMLButtonElement>("sp-fullscreen-btn");
const spLockHint = element("sp-lock-hint");
const warmBanner = element("warm-banner");
const warmBannerMeta = element("warm-banner-meta");
const bootProgress = element("boot-progress");
const bootBarFill = element("boot-bar-fill");
const bootStepLabel = element("boot-step-label");
const bootTimerEl = element("boot-timer");
const hudTelemetry = element("hud-telemetry");
const hudRes = element("hud-res");
const hudFps = element("hud-fps");
const hudTransport = element("hud-transport");
const hudNetSep = element("hud-net-sep");
const hudNet = element("hud-net");
const hudLockSep = element("hud-lock-sep");
const hudLock = element("hud-lock");
const toastHost = element("toast-host");

const terminal = createTerminal(element("terminal"));
let vm: KernelHandle | undefined;
let terminalConnectedVm: KernelHandle | undefined;
let audioOut: AudioOut | undefined;
let hostedHandle: HostedDisplayHandle | undefined;
let runtime: Runtime = { mode: "browser", storage: "local" };
let stopHosted: (() => Promise<void>) | undefined;
let activeCloudConnection: DesktopConnection | undefined;
let activeCloudOverlayStore: string | undefined;
let activeOverlaySyncer: CloudOverlaySyncer | undefined;
let activeProfile: DesktopProfile | undefined;
let syncingOverlay = false;
let fxFull = false;
let stickySuper = false;
let superAlias: SuperAliasMode = "ctrl-alt";
let keysLocked = false;
const profiles = new Map([
  ["openbox", openbox],
  ["hyprland", hyprland],
  ["omarchy", omarchy],
]);
const selectedProfile = () => profiles.get(profileSelect.value) ?? openbox;
let active = false;
let shuttingDown = false;
let currentLayout: DesktopKeyboardLayout = "us";
let bootStartMs = 0;
let bootTimerInterval = 0;
let currentUser: Session | null = null;

// Restore persisted desktop UX preferences
try {
  const savedAlias = localStorage.getItem("kerndesk:superAlias");
  if (savedAlias === "ctrl-alt" || savedAlias === "alt-left" || savedAlias === "native") {
    superAlias = savedAlias;
    superAliasSelect.value = savedAlias;
  }
  if (localStorage.getItem("kerndesk:dockAutohide") === "1") {
    floatingDockZone.dataset.autohide = "true";
    dockAutohideBtn.setAttribute("aria-pressed", "true");
  }
  const savedRes = localStorage.getItem("kerndesk:resolution");
  if (savedRes && Array.from(resolutionSelect.options).some(opt => opt.value === savedRes)) {
    resolutionSelect.value = savedRes;
  }
} catch {
  // ignore
}

// Populate keyboard layout selector safely
kbdSelect.replaceChildren(
  ...DESKTOP_KEYBOARD_LAYOUTS.map(l => {
    const opt = document.createElement("option");
    opt.value = l.id;
    opt.textContent = l.label;
    return opt;
  })
);

function setState(state: "idle" | "booting" | "running" | "error") {
  document.body.dataset.state = state;
}

function toast(message: string, kind: "info" | "success" | "error" = "info") {
  const el = document.createElement("div");
  el.className = "toast";
  el.dataset.kind = kind;
  el.textContent = message;
  toastHost.appendChild(el);
  window.setTimeout(() => el.remove(), 2600);
}

function ensureTerminalConnected() {
  const current = vm;
  if (!current || shuttingDown || terminalConnectedVm === current) return;
  terminalConnectedVm = current;
  void terminal.connect(current).catch(error => {
    if (terminalConnectedVm === current) terminalConnectedVm = undefined;
    if (!shuttingDown && vm === current) terminal.line(String(error));
  });
}

function showTerminal(visible: boolean) {
  panel.hidden = !visible;
  toggleBtn.setAttribute("aria-expanded", String(visible));
  if (visible) {
    terminal.fit();
    ensureTerminalConnected();
  }
}

function setBootStep(step: "kernel" | "storage" | "wayland" | "desktop", label: string, pct: number) {
  bootProgress.hidden = false;
  bootStepLabel.textContent = label;
  bootBarFill.style.width = `${pct}%`;
  const order = ["kernel", "storage", "wayland", "desktop"];
  const idx = order.indexOf(step);
  bootProgress.querySelectorAll<HTMLElement>(".boot-step").forEach(el => {
    const stepIdx = order.indexOf(el.dataset.step ?? "");
    el.classList.toggle("done", stepIdx < idx);
    el.classList.toggle("active", stepIdx === idx);
  });
}

function startBootTimer() {
  bootStartMs = performance.now();
  clearInterval(bootTimerInterval);
  bootTimerEl.textContent = "0.0s";
  bootTimerInterval = window.setInterval(() => {
    const secs = (performance.now() - bootStartMs) / 1000;
    bootTimerEl.textContent = `${secs.toFixed(1)}s`;
  }, 100);
}

function stopBootTimer() {
  clearInterval(bootTimerInterval);
  bootTimerInterval = 0;
}

function setStickySuper(next: boolean) {
  stickySuper = next;
  dockSuperBtn.setAttribute("aria-pressed", String(next));
}

function setKeysLocked(locked: boolean) {
  keysLocked = locked;
  hudLockSep.hidden = !(active && locked);
  hudLock.hidden = !(active && locked);
  spLockHint.textContent = locked
    ? "Keyboard locked — Super, Alt+Tab, and Ctrl+W go straight to Omarchy (hold Esc to exit)"
    : "Fullscreen captures real Super, Alt+Tab, and Ctrl+W";
  spFullscreenBtn.textContent = document.fullscreenElement ? "Exit Fullscreen" : "Fullscreen + Lock Keys";
}

function setRunningControls(visible: boolean, isOmarchy: boolean, isBrowser: boolean) {
  floatingDockZone.hidden = !(visible && isOmarchy);
  if (!visible) {
    shortcutsPopover.hidden = true;
    dropOverlay.hidden = true;
    setStickySuper(false);
    setKeysLocked(false);
  }
  themeSelect.hidden = !(visible && isOmarchy);
  wallpaperBtn.hidden = !(visible && isOmarchy);
  syncBtn.hidden = !(visible && isBrowser && Boolean(activeCloudOverlayStore));
  uploadBtn.hidden = !visible;
  fxBtn.hidden = !(visible && isOmarchy && isBrowser);
  shortcutsBtn.hidden = !(visible && isOmarchy);
  resolutionSelect.hidden = !visible;
  kbdSelect.hidden = !visible;
  pasteBtn.hidden = !visible;
  copyBtn.hidden = !visible;
  releaseBtn.hidden = !visible;
  audioBtn.hidden = !(visible && isBrowser && Boolean(audioOut));
  hudTelemetry.hidden = !visible;
  hudNetSep.hidden = !(visible && runtime.wisp);
  hudNet.hidden = !(visible && runtime.wisp);
  hudLockSep.hidden = !(visible && keysLocked);
  hudLock.hidden = !(visible && keysLocked);
}

const SHORTCUT_CHORDS: Record<string, readonly number[]> = {
  "super+space": [LINUX_KEY.LEFTMETA, LINUX_KEY.SPACE],
  "super+enter": [LINUX_KEY.LEFTMETA, LINUX_KEY.ENTER],
  "super+w": [LINUX_KEY.LEFTMETA, LINUX_KEY.W],
  "super+f": [LINUX_KEY.LEFTMETA, LINUX_KEY.F],
  "super+v": [LINUX_KEY.LEFTMETA, LINUX_KEY.V],
  "super+1": [LINUX_KEY.LEFTMETA, LINUX_KEY.DIGIT_1],
  "super+2": [LINUX_KEY.LEFTMETA, LINUX_KEY.DIGIT_2],
  "super+3": [LINUX_KEY.LEFTMETA, LINUX_KEY.DIGIT_3],
  "super+4": [LINUX_KEY.LEFTMETA, LINUX_KEY.DIGIT_4],
};

async function triggerDesktopChord(chordName: string) {
  const codes = SHORTCUT_CHORDS[chordName];
  if (!codes) return;
  canvas.focus();
  if (hostedHandle) {
    await hostedHandle.sendChord(codes);
  } else if (vm?.evdev) {
    await sendKeyChord(vm.evdev, codes);
  }
}

async function syncOverlayNow(notify: boolean) {
  const conn = activeCloudConnection;
  const storeName = activeCloudOverlayStore;
  const syncer = activeOverlaySyncer;
  const current = vm;
  if (!conn || !storeName || !syncer || !current || syncingOverlay) return;
  syncingOverlay = true;
  syncBtn.disabled = true;
  syncBtn.textContent = "Syncing…";
  try {
    const canFreeze = activeProfile?.id === "arch-omarchy";
    const { blocksSynced, bytesSynced } = await syncer.sync(storeName, conn, {
      clearAfterSync: false,
      withQuiesce: async capture => {
        await current.sync({ timeout: 15_000 });
        if (!canFreeze) return capture();
        let frozen = false;
        try {
          const freezeRes = await current.exec("sudo", ["/usr/bin/fsfreeze", "--freeze", "/data"], {
            signal: AbortSignal.timeout(10_000),
          });
          frozen = freezeRes.exitCode === 0;
          if (frozen) await new Promise(resolve => window.setTimeout(resolve, 80));
        } catch {
          frozen = false;
        }
        try {
          return await capture();
        } finally {
          if (frozen) {
            await current
              .exec("sudo", ["/usr/bin/fsfreeze", "--unfreeze", "/data"], { signal: AbortSignal.timeout(10_000) })
              .catch(() => {});
          }
        }
      },
    });
    syncBtn.textContent = "Synced";
    window.setTimeout(() => {
      if (!syncingOverlay) syncBtn.textContent = "Sync";
    }, 2400);
    if (notify) {
      if (blocksSynced > 0) {
        const kb = Math.max(4, Math.round(bytesSynced / 1024));
        toast(`Synced ${kb >= 1024 ? `${(kb / 1024).toFixed(1)} MiB` : `${kb} KiB`} to Cloudron`, "success");
      } else {
        toast("Cloudron disk is already up to date", "info");
      }
    }
  } catch (error) {
    syncBtn.textContent = "Sync";
    if (notify) toast(`Sync failed: ${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    syncingOverlay = false;
    syncBtn.disabled = false;
  }
}

function sanitizeFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "").trim().slice(0, 128);
  return cleaned || `upload-${Date.now()}.bin`;
}

async function uploadFilesToDesktop(files: FileList | File[]) {
  const list = Array.from(files);
  if (!list.length || (!vm && !activeCloudConnection)) return;
  for (const file of list) {
    if (file.size > MAX_UPLOAD_BYTES) {
      toast(`${file.name} exceeds the 25 MiB upload limit`, "error");
      continue;
    }
    const safeName = sanitizeFilename(file.name);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (hostedHandle && activeCloudConnection) {
        await activeCloudConnection.uploadFile(safeName, bytes);
      } else if (vm) {
        const res = await vm.exec(
          "sh",
          ["-c", 'mkdir -p "$HOME/Downloads" && cat > "$HOME/Downloads/$1"', "kerndesk-upload", safeName],
          { input: bytes, signal: AbortSignal.timeout(30_000) }
        );
        if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Upload failed");
      }
      toast(`Uploaded ${safeName} → ~/Downloads`, "success");
    } catch (error) {
      toast(`Upload failed (${safeName}): ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }
  canvas.focus();
}

function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  statusEl.textContent = message;
  setState("error");
  terminal.line(message);
  showTerminal(true);
}

async function fetchSession(): Promise<Session | null> {
  const response = await fetch("/api/session", { cache: "no-store" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("KernDesk could not load your session.");
  return response.json();
}

async function waylandExecLocal(current: KernelHandle, command: string, input?: string, timeoutMs = 10_000) {
  const wrapper = [
    'export XDG_RUNTIME_DIR="/run/user/$(id -u)"',
    'export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display" 2>/dev/null || echo wayland-1)"',
    'export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/kerndesk-bus"',
    'export OMARCHY_PATH=/usr/share/omarchy',
    'for s in "$XDG_RUNTIME_DIR"/hypr/*/.socket.sock; do [ -S "$s" ] && { d="${s%/*}"; export HYPRLAND_INSTANCE_SIGNATURE="${d##*/}"; break; }; done',
    command,
  ].join("\n");
  return current.exec("sh", ["-c", wrapper], {
    signal: AbortSignal.timeout(timeoutMs),
    ...(input !== undefined ? { input } : {}),
  });
}

async function applyLocalKeyboardLayout(current: KernelHandle, profile: DesktopProfile, layout: DesktopKeyboardLayout, notify: boolean) {
  const spec = layoutSpec(layout);
  try {
    if (profile.id === "arch-omarchy" || profile.id === "debian-hyprland") {
      const lua = `hl.config({ input = { kb_layout = "${spec.hyprLayout}", kb_variant = "${spec.hyprVariant}" } })`;
      const fallback = `hyprctl -i 0 keyword input:kb_layout ${spec.hyprLayout} && hyprctl -i 0 keyword input:kb_variant '${spec.hyprVariant}'`;
      const res = await waylandExecLocal(current, `hyprctl -i 0 eval '${lua}' >/dev/null 2>&1 || (${fallback})`);
      if (notify && res.exitCode === 0) toast(`Keyboard → ${spec.label}`, "success");
    } else {
      const res = await current.exec("setxkbmap", [...spec.xkbArgs], {
        env: { DISPLAY: ":0" },
        signal: AbortSignal.timeout(5_000),
      });
      if (notify && res.exitCode === 0) toast(`Keyboard → ${spec.label}`, "success");
    }
  } catch {
    // ignore if guest compositor isn't accepting layout commands yet
  }
}

async function populateLocalThemes(current: KernelHandle) {
  try {
    const res = await waylandExecLocal(
      current,
      'cur=$(cat "$HOME/.local/state/omarchy/current/theme.name" 2>/dev/null || echo tokyo-night); printf "%s\\n" "$cur"; ls -1 /usr/share/omarchy/themes 2>/dev/null | sort'
    );
    const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const currentTheme = lines[0] || "tokyo-night";
    const themes = lines.slice(1);
    if (themes.length) populateThemeSelect(currentTheme, themes);
  } catch {
    // ignore
  }
}

function populateThemeSelect(currentTheme: string, themes: string[]) {
  const formatName = (slug: string) =>
    slug
      .split("-")
      .map(part => (part ? part[0].toUpperCase() + part.slice(1) : ""))
      .join(" ");
  const validThemes = themes.filter(t => THEME_NAME_RE.test(t));
  if (!validThemes.length) return;
  themeSelect.replaceChildren(
    ...validThemes.map(t => {
      const opt = document.createElement("option");
      opt.value = t;
      opt.textContent = formatName(t);
      opt.selected = t === currentTheme;
      return opt;
    })
  );
}

const LOCAL_APP_CMDS: Record<OmarchyAppAction, string> = {
  launcher: "pkill -x fuzzel 2>/dev/null || fuzzel",
  terminal: "foot --app-id=kerndesk-terminal",
  files: "kerndesk-launch-files",
  browser: "kerndesk-launch-browser",
  editor: "foot --app-id=kerndesk-nvim nvim",
  monitor: "foot --app-id=kerndesk-btop btop",
  office: "kerndesk-launch-office",
  wallpaper: "kerndesk-cycle-wallpaper",
  close: "hyprctl -i 0 dispatch killactive",
};

async function launchOmarchyApp(app: OmarchyAppAction) {
  if (hostedHandle) {
    hostedHandle.launchApp(app);
    canvas.focus();
    return;
  }
  const current = vm;
  if (!current) return;
  canvas.focus();
  if (app === "close") {
    await waylandExecLocal(
      current,
      `hyprctl -i 0 dispatch killactive >/dev/null 2>&1 || hyprctl -i 0 eval 'hl.dispatch("killactive", "")' >/dev/null 2>&1`
    ).catch(() => {});
    return;
  }
  const cmd = LOCAL_APP_CMDS[app];
  if (!cmd) return;
  const escaped = cmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  await waylandExecLocal(
    current,
    `hyprctl -i 0 eval 'hl.dispatch("exec", "${escaped}")' >/dev/null 2>&1 || (setsid -f sh -c '${cmd}' </dev/null >/dev/null 2>&1)`
  ).catch(() => {});
}

async function sendClipboardToDesktop(text: string, paste: boolean) {
  if (!text) return;
  if (hostedHandle) {
    hostedHandle.sendClipboard(text, paste);
    canvas.focus();
    return;
  }
  const current = vm;
  if (!current) return;
  const profile = selectedProfile();
  try {
    if (profile.id === "arch-omarchy" || profile.id === "debian-hyprland") {
      await waylandExecLocal(current, "wl-copy >/dev/null 2>&1", text.slice(0, 256 * 1024));
      if (paste && current.evdev) {
        current.evdev.releaseAll();
        await new Promise(r => setTimeout(r, 35));
        current.evdev.key(29, true);
        current.evdev.key(42, true);
        await new Promise(r => setTimeout(r, 20));
        current.evdev.key(47, true);
        await new Promise(r => setTimeout(r, 25));
        current.evdev.key(47, false);
        await new Promise(r => setTimeout(r, 15));
        current.evdev.key(42, false);
        current.evdev.key(29, false);
      }
      toast(`Pasted ${text.length} chars to desktop`, "success");
    } else {
      await current.exec("sh", ["-c", "xclip -selection clipboard && xclip -selection primary"], {
        env: { DISPLAY: ":0" },
        input: text.slice(0, 256 * 1024),
        signal: AbortSignal.timeout(5_000),
      });
      toast(`Copied ${text.length} chars to X11 clipboard`, "success");
    }
  } catch {
    toast("Clipboard helper unavailable in guest", "error");
  }
  canvas.focus();
}

async function copyDesktopClipboard() {
  if (hostedHandle) {
    hostedHandle.requestClipboard();
    canvas.focus();
    return;
  }
  const current = vm;
  if (!current) return;
  const profile = selectedProfile();
  try {
    const res =
      profile.id === "arch-omarchy" || profile.id === "debian-hyprland"
        ? await waylandExecLocal(current, "wl-paste --no-newline 2>/dev/null || wl-paste --primary --no-newline 2>/dev/null || true")
        : await current.exec("sh", ["-c", "xclip -o -selection clipboard 2>/dev/null || xclip -o -selection primary 2>/dev/null || true"], {
            env: { DISPLAY: ":0" },
            signal: AbortSignal.timeout(5_000),
          });
    if (!res.stdout) {
      toast("Desktop clipboard is empty", "info");
      return;
    }
    await writeToBrowserClipboard(res.stdout);
  } catch {
    toast("Could not read desktop clipboard", "error");
  }
  canvas.focus();
}

async function writeToBrowserClipboard(text: string) {
  if (!text) {
    toast("Desktop clipboard is empty", "info");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${text.length} chars from desktop`, "success");
  } catch {
    window.prompt("Copy text from Linux desktop:", text);
  }
}

function parseSelectedResolution(): { width: number; height: number } {
  const val = resolutionSelect.value;
  if (val === "fit") {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(640, Math.min(1920, Math.floor(rect.width / 2) * 2));
    const h = Math.max(480, Math.min(1200, Math.floor(rect.height / 2) * 2));
    return { width: w || 1280, height: h || 720 };
  }
  const [w, h] = val.split("x").map(Number);
  return { width: w || 1024, height: h || 640 };
}

function applyResolution() {
  const { width, height } = parseSelectedResolution();
  if (hostedHandle) {
    hostedHandle.resize(width, height);
    toast(`Display → ${width}×${height}`, "info");
    canvas.focus();
    return;
  }
  if (vm) {
    vm.updateDisplaySize({ width, height });
    toast(`Display → ${width}×${height}`, "info");
    canvas.focus();
  }
}

async function runBrowserDesktop(user: Session, profile: DesktopProfile, connection?: DesktopConnection) {
  setState("booting");
  startBootTimer();
  setBootStep("kernel", "Booting Linux WebAssembly kernel…", 20);
  statusEl.textContent = "Booting Linux in this browser…";
  let diskError = "";
  const initialDisplay = parseSelectedResolution();
  const guest = await boot({
    profile,
    session: user,
    runtime,
    display: initialDisplay,
    log: terminal.line,
    onDiskError: error => {
      diskError = `Disk write failed: ${String(error)}`;
      report(diskError);
    },
    onAudioState: state => {
      audioBtn.textContent = state === "running" ? "Audio On" : state === "muted" ? "Muted" : "Audio";
    },
    connection,
  });
  const current = guest.vm;
  vm = current;
  terminalConnectedVm = undefined;
  audioOut = guest.audio;
  const syncer = connection && guest.cloudOverlayStore ? new CloudOverlaySyncer() : undefined;
  activeCloudConnection = connection;
  activeCloudOverlayStore = guest.cloudOverlayStore;
  activeOverlaySyncer = syncer;
  activeProfile = profile;
  fxFull = false;
  fxBtn.textContent = "FX: Fast";
  const heartbeat = connection?.heartbeat(error => {
    diskError = String(error);
    void current.stop({ code: 1, reason: diskError });
  });
  let detachDisplay: (() => void) | undefined;
  let readinessTimeout: number | undefined;
  let periodicSyncTimer: number | undefined;
  let exitResult: { code: number; reason?: string } | undefined;
  try {
    const disk = guest.localDisk;
    if (!connection && !disk?.persistent) throw new Error(disk?.notice ?? "The browser could not open a persistent desktop disk.");
    setBootStep("storage", profile.prepareMessage, 48);
    let seenScanout = false;
    let desktopReady = false;
    const isOmarchy = profile.id === "arch-omarchy";

    const revealDesktop = () => {
      if (!seenScanout || !desktopReady || !canvas.hidden || shuttingDown) return;
      clearTimeout(readinessTimeout);
      stopBootTimer();
      setBootStep("desktop", "Omarchy ready", 100);
      bootProgress.hidden = true;
      canvas.hidden = false;
      stageIdle.hidden = true;
      displayMessage.hidden = true;
      setState("running");
      fitCanvasCss();
      const elapsed = ((performance.now() - bootStartMs) / 1000).toFixed(1);
      statusEl.textContent =
        diskError ||
        `Desktop running locally · ${guest.backend === "server" ? "Cloudron" : guest.backend === "opfs" ? "OPFS" : "IndexedDB"} storage`;
      const gpuLabel = guest.isSoftwareGpu ? "Software GPU" : "WebGL2";
      const cpuLabel = guest.cpus > 1 ? `${guest.cpus}c SMP` : "1c UP";
      hudTransport.textContent = `${cpuLabel} · ${gpuLabel} · ${elapsed}s`;
      probeBtn.disabled = false;
      setRunningControls(true, isOmarchy, true);
      void applyLocalKeyboardLayout(current, profile, currentLayout, false);
      if (isOmarchy) void populateLocalThemes(current);
      if (guest.isSoftwareGpu) {
        toast("Software GPU detected — enable hardware acceleration in browser settings for higher FPS", "info");
      }
      if (connection && guest.cloudOverlayStore) {
        periodicSyncTimer = window.setInterval(() => {
          if (!shuttingDown) void syncOverlayNow(false);
        }, 90_000);
      }
      canvas.focus();
    };

    detachDisplay = attachDisplay(current, canvas, {
      onScanout: () => {
        seenScanout = true;
        revealDesktop();
      },
      onMetrics: ({ fps, width, height }) => {
        hudRes.textContent = `${width}×${height}`;
        hudFps.textContent = `${fps} fps`;
        fitCanvasCss();
      },
      onPaste: text => {
        void sendClipboardToDesktop(text, true);
      },
      onCopyShortcut: () => {
        void copyDesktopClipboard();
      },
      getSuperAlias: () => superAlias,
      getStickySuper: () => stickySuper,
      onStickySuperConsumed: () => setStickySuper(false),
    });

    stopBtn.disabled = false;
    statusEl.textContent = profile.prepareMessage;
    // Keep terminal open during Debian cold install; for pre-baked Omarchy keep splash clean unless user opens it
    if (!isOmarchy) showTerminal(true);

    if (!isOmarchy) {
      const installer = await current.spawn("sh", ["-c", profile.desktopScript, "kerndesk", "--install"], { pty: false });
      const [, , result] = await Promise.all([terminal.read(installer.stdout), terminal.read(installer.stderr), installer.ended]);
      if (shuttingDown) {
        await current.exited;
        return;
      }
      if (result.type !== "exit" || result.code !== 0) {
        throw new Error("Desktop package installation failed. See the terminal for details.");
      }
    }

    setBootStep("wayland", `Starting ${profile.name}…`, 74);
    statusEl.textContent = `Starting ${profile.name} and waiting for a GPU frame…`;
    const desktop = await current.spawn("sh", ["-c", profile.desktopScript], { pty: false });
    const readinessFailure = new Promise<never>((_resolve, reject) => {
      readinessTimeout = window.setTimeout(
        () => reject(new Error("The desktop did not present a GPU frame. See the terminal for details.")),
        165_000
      );
    });
    const readDesktop = async () => {
      const decoder = new TextDecoder();
      let output = "";
      for await (const chunk of desktop.stdout) {
        const message = decoder.decode(chunk, { stream: true });
        terminal.line(message.trimEnd());
        output = (output + message).slice(-512);
        if (message.includes("[omarchy] services ready")) {
          setBootStep("wayland", "Starting Hyprland Wayland compositor…", 64);
        }
        if (message.includes("[omarchy] hyprland ready")) {
          setBootStep("desktop", "Launching Omarchy wallpaper & terminal…", 86);
        }
        if (output.includes(profile.readyMessage)) {
          desktopReady = true;
          revealDesktop();
        }
      }
    };
    // Only spawn the interactive console PTY eagerly if the terminal drawer is already open.
    if (!panel.hidden) ensureTerminalConnected();
    const desktopEnd = Promise.all([readDesktop(), terminal.read(desktop.stderr), desktop.ended]);
    try {
      await Promise.race([current.exited, desktopEnd, readinessFailure]);
    } catch (error) {
      if (!shuttingDown) throw error;
    }
    if (shuttingDown) {
      exitResult = await current.exited;
    } else {
      throw new Error(diskError || "The Linux desktop exited. See the terminal for details.");
    }
  } finally {
    stopBootTimer();
    clearTimeout(readinessTimeout);
    clearInterval(periodicSyncTimer);
    detachDisplay?.();
    if (!shuttingDown) await current.stop();
    else await current.exited;
    if (connection && guest.cloudOverlayStore && syncer) {
      try {
        if (shuttingDown) statusEl.textContent = "Syncing modified disk blocks to Cloudron…";
        await syncer.sync(guest.cloudOverlayStore, connection, { clearAfterSync: shuttingDown });
      } catch (error) {
        diskError = `Cloudron disk sync failed: ${error instanceof Error ? error.message : String(error)}`;
        report(diskError);
      }
    }
    if (shuttingDown && exitResult) {
      statusEl.textContent = diskError || (exitResult.code === 0 ? "Desktop shut down." : `Desktop stopped: ${exitResult.reason}`);
      if (!diskError) setState("idle");
    }
    heartbeat?.();
    activeCloudConnection = undefined;
    activeCloudOverlayStore = undefined;
    activeOverlaySyncer = undefined;
    activeProfile = undefined;
    terminalConnectedVm = undefined;
    audioOut = undefined;
  }
}

async function runHostedDesktop(connection: DesktopConnection) {
  setState("booting");
  activeCloudConnection = connection;
  startBootTimer();
  setBootStep(
    connection.reconnected ? "desktop" : "wayland",
    connection.reconnected ? "Reconnecting to warm Cloudron desktop…" : "Starting Omarchy on Cloudron…",
    connection.reconnected ? 90 : 55
  );
  statusEl.textContent = connection.reconnected ? "Reconnecting to Omarchy on Cloudron…" : "Starting Omarchy on Cloudron…";
  stopBtn.disabled = false;
  let timer = 0;
  let handle: HostedDisplayHandle | undefined;
  let revealed = false;

  try {
    await new Promise<void>((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("The Cloudron desktop did not present a frame.")), 180_000);
      handle = attachHostedDisplay(connection, canvas, {
        onFrame: () => {
          if (shuttingDown || revealed) return;
          revealed = true;
          clearTimeout(timer);
          stopBootTimer();
          bootProgress.hidden = true;
          canvas.hidden = false;
          stageIdle.hidden = true;
          displayMessage.hidden = true;
          setState("running");
          fitCanvasCss();
          statusEl.textContent = "Desktop running on Cloudron · Cloudron storage";
          setRunningControls(true, true, false);
          if (currentLayout !== "us") handle?.setLayout(currentLayout);
          handle?.listThemes();
          canvas.focus();
        },
        onMetrics: ({ fps, width, height, transport }) => {
          hudRes.textContent = `${width}×${height}`;
          hudFps.textContent = fps > 0 ? `${fps} fps` : "idle";
          hudTransport.textContent = transport === "ws" ? "Cloudron WS" : "Cloudron HTTP";
          fitCanvasCss();
        },
        onThemes: ({ current, themes }) => {
          if (themes.length) populateThemeSelect(current, themes);
        },
        onClipboardData: text => {
          void writeToBrowserClipboard(text);
        },
        onNotice: (msg, kind) => toast(msg, kind),
        onError: error => {
          if (!shuttingDown) reject(error);
        },
        getSuperAlias: () => superAlias,
        getStickySuper: () => stickySuper,
        onStickySuperConsumed: () => setStickySuper(false),
      });
      hostedHandle = handle;

      stopHosted = async () => {
        shuttingDown = true;
        stopBtn.disabled = true;
        handle?.detach();
        statusEl.textContent = "Shutting down and saving the Cloudron disk…";
        try {
          statusEl.textContent = (await connection.close())
            ? "Desktop shut down."
            : "Cloudron stopped the guest before a clean shutdown.";
          setState("idle");
          resolve();
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    stopBootTimer();
    clearTimeout(timer);
    handle?.detach();
    hostedHandle = undefined;
    stopHosted = undefined;
    activeCloudConnection = undefined;
  }
}

async function refreshWarmStatus() {
  if (runtime.storage !== "server" || runtime.mode !== "cloudron" || active) {
    warmBanner.hidden = true;
    reconnectBtn.hidden = true;
    return;
  }
  const st = await DesktopConnection.status().catch(() => null);
  const canReconnect = Boolean(st?.canReconnect);
  warmBanner.hidden = !canReconnect;
  reconnectBtn.hidden = !canReconnect;
  if (canReconnect && st?.bootMs) {
    warmBannerMeta.textContent = `Live on Cloudron (booted in ${(st.bootMs / 1000).toFixed(1)}s) — reconnect instantly.`;
  }
}

async function run(user: Session, profile: DesktopProfile, reconnect = false) {
  if (active) return;
  active = true;
  warmBanner.hidden = true;
  reconnectBtn.hidden = true;
  profileSelect.disabled = true;
  startBtn.disabled = true;
  splashStartBtn.disabled = true;
  splashStartBtn.hidden = true;
  terminal.reset();
  let connection: DesktopConnection | undefined;
  try {
    if (runtime.storage === "server") {
      statusEl.textContent = reconnect ? "Reconnecting to your Cloudron desktop…" : "Opening your Cloudron disk…";
      const { width, height } = parseSelectedResolution();
      connection = await DesktopConnection.open({ reconnect, width, height });
      if (runtime.mode === "cloudron") await runHostedDesktop(connection);
      else await runBrowserDesktop(user, profile, connection);
    } else {
      void navigator.storage?.persist().catch(() => {});
      if (!navigator.locks) throw new Error("This browser cannot lock the desktop disk.");
      await navigator.locks.request(`kerndesk:${profile.id}:${user.storageId}`, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error("This desktop is already open in another tab.");
        await runBrowserDesktop(user, profile);
      });
    }
  } catch (error) {
    report(error);
  } finally {
    if (connection && runtime.mode === "browser") await connection.close().catch(report);
    else if (connection && shuttingDown) await connection.close().catch(() => {});
    vm = undefined;
    hostedHandle = undefined;
    active = false;
    shuttingDown = false;
    bootProgress.hidden = true;
    setRunningControls(false, false, false);
    profileSelect.disabled = runtime.storage === "server";
    startBtn.disabled = false;
    splashStartBtn.disabled = false;
    splashStartBtn.hidden = false;
    stopBtn.disabled = true;
    probeBtn.disabled = true;
    canvas.hidden = true;
    canvas.style.width = "";
    canvas.style.height = "";
    stageIdle.hidden = false;
    displayMessage.hidden = false;
    void refreshWarmStatus();
  }
}

async function shutdown(profile: DesktopProfile) {
  const current = vm;
  if (!current) return;
  shuttingDown = true;
  stopBtn.disabled = true;
  probeBtn.disabled = true;
  statusEl.textContent =
    runtime.storage === "server" ? "Shutting down and saving the Cloudron disk…" : "Shutting down and saving the browser disk…";
  const deadline = AbortSignal.timeout(profile.shutdownTimeoutMs);
  const poweroff = current.exec("sudo", ["poweroff"], { signal: deadline }).catch(() => {});
  const expired = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
  const outcome = await Promise.race([current.exited, expired]);
  if (!outcome) await current.stop({ code: 1, reason: "guest shutdown timed out" });
  await poweroff;
}

async function checkGraphics(profile: DesktopProfile) {
  const current = vm;
  if (!current) return;
  probeBtn.disabled = true;
  showTerminal(true);
  const result = await current.exec("sh", profile.graphicsProbe, {
    signal: AbortSignal.timeout(25_000),
  });
  terminal.line(result.stdout);
  if (result.stderr) terminal.line(result.stderr);
  if (vm === current && !shuttingDown) probeBtn.disabled = false;
}

function updateProfileLabel() {
  const profile = selectedProfile();
  displayMessage.textContent = `${profile.distribution} · ${profile.name}`;
  splashStartBtn.textContent = profile.id === "arch-omarchy" ? "Launch Omarchy" : `Launch ${profile.name}`;
  modePill.textContent =
    runtime.mode === "cloudron"
      ? "Cloudron Hosted"
      : runtime.storage === "server"
        ? "Browser · Cloudron Disk"
        : profile.id === "arch-omarchy"
          ? "Omarchy Local"
          : "Local Dev";
}

// Event wiring
profileSelect.onchange = () => {
  updateProfileLabel();
  statusEl.textContent = "Ready to start.";
};
toggleBtn.onclick = () => showTerminal(Boolean(panel.hidden));
stopBtn.onclick = () => void (stopHosted ? stopHosted() : shutdown(selectedProfile())).catch(report);
probeBtn.onclick = () =>
  void checkGraphics(selectedProfile()).catch(error => {
    if (!shuttingDown && vm) {
      report(error);
      probeBtn.disabled = false;
    }
  });

floatingDock.querySelectorAll<HTMLButtonElement>(".fdock-btn[data-app]").forEach(btn => {
  btn.onclick = () => {
    const app = btn.dataset.app as OmarchyAppAction | undefined;
    if (app) void launchOmarchyApp(app);
  };
});

floatingDock.querySelectorAll<HTMLButtonElement>(".fdock-ws[data-ws]").forEach(btn => {
  btn.onclick = () => {
    const ws = btn.dataset.ws;
    if (ws) void triggerDesktopChord(`super+${ws}`);
  };
});

dockSuperBtn.onclick = () => {
  const next = !stickySuper;
  setStickySuper(next);
  if (next) toast("Super armed — press next key (Space, Enter, W, 1–4…)", "info");
  canvas.focus();
};

const toggleShortcutsPopover = () => {
  shortcutsPopover.hidden = !shortcutsPopover.hidden;
  if (shortcutsPopover.hidden) canvas.focus();
};
shortcutsBtn.onclick = toggleShortcutsPopover;
dockShortcutsBtn.onclick = toggleShortcutsPopover;
spCloseBtn.onclick = () => {
  shortcutsPopover.hidden = true;
  canvas.focus();
};

superAliasSelect.onchange = () => {
  const val = superAliasSelect.value;
  if (val !== "ctrl-alt" && val !== "alt-left" && val !== "native") return;
  superAlias = val;
  try {
    localStorage.setItem("kerndesk:superAlias", val);
  } catch {
    // ignore
  }
  toast(`Super alias → ${superAliasSelect.selectedOptions[0]?.textContent ?? val}`, "info");
  canvas.focus();
};

shortcutsPopover.querySelectorAll<HTMLButtonElement>(".sp-item").forEach(btn => {
  btn.onclick = () => {
    shortcutsPopover.hidden = true;
    const chord = btn.dataset.chord;
    const app = btn.dataset.app as OmarchyAppAction | undefined;
    if (chord) void triggerDesktopChord(chord);
    else if (app) void launchOmarchyApp(app);
  };
});

dockAutohideBtn.onclick = () => {
  const next = floatingDockZone.dataset.autohide !== "true";
  floatingDockZone.dataset.autohide = next ? "true" : "false";
  dockAutohideBtn.setAttribute("aria-pressed", String(next));
  try {
    localStorage.setItem("kerndesk:dockAutohide", next ? "1" : "0");
  } catch {
    // ignore
  }
  toast(next ? "Dock auto-hide enabled (hover bottom edge)" : "Dock pinned", "info");
  canvas.focus();
};

syncBtn.onclick = () => {
  void syncOverlayNow(true);
  canvas.focus();
};

uploadBtn.onclick = () => {
  uploadInput.value = "";
  uploadInput.click();
};

uploadInput.onchange = () => {
  if (uploadInput.files?.length) void uploadFilesToDesktop(uploadInput.files);
};

// Drag & Drop files directly onto the desktop canvas -> ~/Downloads
let dragDepth = 0;
const isFileDrag = (event: DragEvent) => Boolean(event.dataTransfer?.types?.includes("Files"));
stage.addEventListener("dragenter", event => {
  if (!active || !isFileDrag(event)) return;
  event.preventDefault();
  dragDepth += 1;
  dropOverlay.hidden = false;
});
stage.addEventListener("dragover", event => {
  if (!active || !isFileDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
});
stage.addEventListener("dragleave", event => {
  if (!isFileDrag(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
stage.addEventListener("drop", event => {
  if (!active || !isFileDrag(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  if (event.dataTransfer?.files?.length) {
    void uploadFilesToDesktop(event.dataTransfer.files);
  }
});

// Warn before accidentally closing a tab with a running local browser desktop.
window.addEventListener("beforeunload", event => {
  if (active && !shuttingDown && runtime.mode === "browser") {
    event.preventDefault();
    event.returnValue = "";
  }
});

fxBtn.onclick = () => {
  const current = vm;
  if (!current) return;
  fxFull = !fxFull;
  fxBtn.textContent = fxFull ? "FX: Full" : "FX: Fast";
  const lua = fxFull
    ? "hl.config({ animations = { enabled = true }, decoration = { blur = { enabled = true }, shadow = { enabled = true } } })"
    : "hl.config({ animations = { enabled = false }, decoration = { blur = { enabled = false }, shadow = { enabled = false } } })";
  void waylandExecLocal(current, `hyprctl -i 0 eval '${lua}' >/dev/null 2>&1`)
    .then(() => toast(fxFull ? "Hyprland animations & blur enabled" : "Hyprland fast VirtIO-GPU mode enabled", "info"))
    .catch(() => {});
  canvas.focus();
};

kbdSelect.onchange = () => {
  const val = kbdSelect.value;
  if (!isValidKeyboardLayout(val)) return;
  currentLayout = val;
  try {
    localStorage.setItem("kerndesk:kbdLayout", val);
  } catch {
    // ignore
  }
  if (hostedHandle) hostedHandle.setLayout(val);
  else if (vm) void applyLocalKeyboardLayout(vm, selectedProfile(), val, true);
  canvas.focus();
};

themeSelect.onchange = () => {
  const theme = themeSelect.value;
  if (!THEME_NAME_RE.test(theme)) return;
  if (hostedHandle) {
    hostedHandle.setTheme(theme);
  } else if (vm) {
    void waylandExecLocal(vm, `kerndesk-set-theme "${theme}"`, undefined, 25_000)
      .then(res => toast(res.exitCode === 0 ? `Theme → ${theme}` : `Theme switch failed`, res.exitCode === 0 ? "success" : "error"))
      .catch(() => {});
  }
  canvas.focus();
};

wallpaperBtn.onclick = () => {
  void launchOmarchyApp("wallpaper");
  toast("Switched wallpaper", "info");
};

resolutionSelect.onchange = () => {
  try {
    localStorage.setItem("kerndesk:resolution", resolutionSelect.value);
  } catch {
    // ignore
  }
  applyResolution();
};

pasteBtn.onclick = async () => {
  let text = "";
  try {
    if (navigator.clipboard?.readText) text = await navigator.clipboard.readText();
  } catch {
    // Safari fallback
  }
  if (!text) {
    const manual = window.prompt("Paste text to send to the Omarchy desktop clipboard:");
    if (!manual) return;
    text = manual;
  }
  await sendClipboardToDesktop(text, true);
};

copyBtn.onclick = () => void copyDesktopClipboard();

releaseBtn.onclick = () => {
  setStickySuper(false);
  hostedHandle?.releaseAll();
  vm?.evdev?.releaseAll();
  toast("Released modifier keys", "info");
  canvas.focus();
};

audioBtn.onclick = () => {
  if (!audioOut) return;
  void audioOut.resume();
  audioOut.muted = !audioOut.muted;
  audioBtn.textContent = audioOut.muted ? "Muted" : "Audio On";
  toast(audioOut.muted ? "Audio muted" : "Audio enabled", "info");
  canvas.focus();
};

const toggleFullscreen = () => {
  shortcutsPopover.hidden = true;
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void stage.requestFullscreen?.().catch(() => {});
  }
  canvas.focus();
};
fullscreenBtn.onclick = toggleFullscreen;
dockFullscreenBtn.onclick = toggleFullscreen;
spFullscreenBtn.onclick = toggleFullscreen;

function fitCanvasCss() {
  if (canvas.hidden || canvas.width < 1 || canvas.height < 1) return;
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  if (sw < 1 || sh < 1) return;
  const scale = Math.min(sw / canvas.width, sh / canvas.height);
  canvas.style.width = `${Math.max(1, Math.floor(canvas.width * scale))}px`;
  canvas.style.height = `${Math.max(1, Math.floor(canvas.height * scale))}px`;
}

let fitResizeTimer = 0;
const scheduleFitResize = () => {
  fitCanvasCss();
  if (resolutionSelect.value !== "fit" || !active) return;
  clearTimeout(fitResizeTimer);
  fitResizeTimer = window.setTimeout(() => applyResolution(), 280);
};
new ResizeObserver(scheduleFitResize).observe(stage);
document.addEventListener("fullscreenchange", () => {
  scheduleFitResize();
  if (document.fullscreenElement === stage) {
    void lockFullscreenKeys().then(locked => {
      setKeysLocked(locked);
      if (locked) toast("Keyboard locked — Super, Alt+Tab & Ctrl+W go to Omarchy (hold Esc to exit)", "success");
    });
    canvas.focus();
  } else {
    unlockFullscreenKeys();
    setKeysLocked(false);
  }
});

// Auto-detect keyboard layout once at startup
void detectKeyboardLayout().then(detected => {
  currentLayout = detected;
  kbdSelect.value = detected;
});

// Boot session bootstrap
void fetchSession()
  .then(async user => {
    currentUser = user;
    if (!user) {
      element("sign-in").hidden = false;
      statusEl.textContent = "Sign in to start your desktop.";
      return;
    }
    const settings = await fetch("/api/runtime", { cache: "no-store" });
    if (!settings.ok) throw new Error("KernDesk could not load its runtime configuration.");
    runtime = await settings.json();
    if (runtime.storage === "server") profileSelect.value = "omarchy";
    if (runtime.mode === "cloudron") {
      probeBtn.hidden = true;
      toggleBtn.hidden = true;
    }
    element("profile").textContent = user.name;
    const logout = element<HTMLFormElement>("sign-out");
    logout.hidden = !user.sso;
    logout.onsubmit = event => {
      if (!active) return;
      event.preventDefault();
      statusEl.textContent = "Shut down the desktop before signing out.";
    };
    updateProfileLabel();
    if (runtime.mode === "browser" && !browserHasJspi()) {
      statusEl.textContent = jspiHelpMessage();
      setState("error");
    } else {
      statusEl.textContent = "Ready to start.";
    }
    profileSelect.disabled = runtime.storage === "server";
    startBtn.disabled = false;
    splashStartBtn.disabled = false;
    splashStartBtn.textContent = selectedProfile().id === "arch-omarchy" ? "Launch Omarchy" : "Launch Desktop";
    startBtn.onclick = () => {
      if (currentUser) void run(currentUser, selectedProfile(), false);
    };
    splashStartBtn.onclick = () => {
      if (currentUser) void run(currentUser, selectedProfile(), false);
    };
    reconnectBtn.onclick = () => {
      if (currentUser) void run(currentUser, selectedProfile(), true);
    };
    warmReconnectBtn.onclick = () => {
      if (currentUser) void run(currentUser, selectedProfile(), true);
    };
    await refreshWarmStatus();
  })
  .catch(report);
