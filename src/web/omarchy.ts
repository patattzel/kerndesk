import "./omarchy.css";
import { warmImage } from "./warm-image.js";
import { createKernel, type KernelHandle } from "unkernel/web";
import hyprland from "../guest/omarchy/session.lua?raw";
import desktop from "../guest/omarchy/desktop.sh?raw";
import { catalog, type AppId } from "../server/catalog-data.js";
import { CloudOverlaySyncer, DesktopConnection } from "./cloud-desktop.js";
import { attachDisplay, lockFullscreenKeys, sendKeyChord, LINUX_KEY as key } from "./display.js";

const imageReads = new AbortController();
const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const canvas = document.querySelector("canvas")!;
const panel = document.querySelector("dialog")!;
const syncer = new CloudOverlaySyncer();
let vm: KernelHandle | undefined;
let connection: DesktopConnection | undefined;
let store = "";
let ready = false;
let shellReady = false;
let diskError: unknown;
let stopping = false;
let exited = false;
let busy = false;
let saveJob: Promise<void> | undefined;
let heartbeat: (() => void) | undefined;
let detach: (() => void) | undefined;
let autoSave: number | undefined;
let preference = "";
const log = (msg: string) => {
  const output = el("log");
  output.textContent = (output.textContent + msg.trim() + "\n").slice(-4000);
  output.scrollTop = output.scrollHeight;
};
const state = (msg: string) => {
  el("state").textContent = msg;
};
function phase(step: number, msg: string) {
  document.querySelector("progress")!.value = step;
  el("phase").textContent = msg;
  log(msg);
}
function controls(enabled: boolean) {
  for (const id of ["term", "menu", "apps", "save", "check"]) button(id).disabled = !enabled;
  button("menu").disabled = !enabled || !shellReady;
  document.body.toggleAttribute("data-ready", enabled);
}
function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  log(message);
  state("Check session");
  el("loading").hidden = false;
  el("phase").textContent = message;
  el("hint").textContent = "Open Session details for more information or use Studio.";
  el("retry").hidden = !!connection;
  document.querySelector("progress")!.hidden = true;
}
function save() {
  if (saveJob) return saveJob;
  const current = vm;
  const conn = connection;
  if (!current || !conn) return Promise.reject(new Error("No active disk."));
  state("Saving…");
  button("save").disabled = true;
  saveJob = syncer
    .sync(store, conn, {
      clearAfterSync: exited,
      withQuiesce: async (capture) => {
        if (!exited && !(await current.sync({ timeout: 20_000 }))) {
          throw new Error("Linux did not finish flushing the disk. Please retry.");
        }
        if (diskError) throw diskError;
        return capture();
      },
    })
    .then(({ bytesSynced }) => {
      const now = new Date().toLocaleTimeString();
      log("Saved " + bytesSynced + " bytes at " + now);
      state("Saved " + now);
    })
    .catch((error) => {
      state("Save failed");
      log(String(error));
      throw error;
    })
    .finally(() => {
      saveJob = undefined;
      button("save").disabled = stopping;
    });
  return saveJob;
}
function autosave() {
  if (!ready || busy || stopping || exited) return;
  void save().catch(() => {});
}
async function release() {
  imageReads.abort();
  clearInterval(autoSave);
  heartbeat?.();
  detach?.();
  await connection?.close();
  connection = undefined;
}
async function studio() {
  if (busy || stopping) return;
  imageReads.abort();
  stopping = true;
  controls(false);
  button("studio").disabled = true;
  try {
    if (ready && vm) {
      el("loading").hidden = false;
      el("hint").textContent = "Keep this tab open until saving completes.";
      phase(3, "Saving your disk…");
      await saveJob;
      if (!exited) {
        await save();
        phase(4, "Shutting down Linux…");
        const signal = AbortSignal.timeout(25_000);
        void vm.exec("sudo", ["-n", "poweroff"], { signal }).catch(() => {});
        await Promise.race([
          vm.exited,
          new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
        ]);
        if (!exited) await vm.stop();
        exited = true;
      }
      await save();
    } else if (vm) await vm.stop();
    await release();
    if (preference) {
      try {
        localStorage.setItem(preference, "studio");
      } catch {
        /* Explicit Studio URL below. */
      }
    }
    location.replace("/?desktop=studio");
  } catch (error) {
    stopping = false;
    button("studio").disabled = false;
    report(error);
    el("hint").textContent = "Keep this tab open. Select Studio to retry saving.";
  }
}

function openPanel(apps = false) {
  el("session").hidden = apps;
  el("catalog").hidden = !apps;
  el("heading").textContent = apps ? "Omarchy apps" : "Session details";
  panel.showModal();
}
const pkg = (id: AppId) => (id === "omadesign" ? "omadesign-bin" : id);
function appList() {
  for (const app of catalog) {
    const row = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = app.name;
    const small = document.createElement("small");
    small.textContent = app.description;
    name.append(small);
    const action = document.createElement("button");
    action.textContent = "Install";
    action.dataset.app = app.id;
    action.onclick = async () => {
      if (busy || !vm) return;
      busy = true;
      const output = el("result");
      try {
        button("studio").disabled = true;
        action.disabled = true;
        if (action.textContent === "Install") {
          output.textContent = "Installing " + app.name + "…";
          // Reuse the guest's package databases between installs.
          const db = await vm.exec("test", ["-s", "/var/lib/pacman/sync/omarchy.db"]);
          const result = await vm.exec("sudo", [
            "-n",
            "pacman",
            db.exitCode === 0 ? "-S" : "-Sy",
            "--needed",
            "--noconfirm",
            pkg(app.id),
          ]);
          output.textContent = (result.stdout + result.stderr).slice(-1200);
          if (result.exitCode !== 0) return;
          action.textContent = "Open";
          await saveJob;
          await save();
          output.textContent = app.name + " installed and saved.";
        } else {
          const proc = await vm.spawn(
            "sh",
            ["-c", launch, "launch", app.id, ...(app.id === "hype" ? ["open"] : [])],
            { pty: false },
          );
          state("Opening " + app.name + "…");
          const launching = el("state").textContent;
          window.setTimeout(() => {
            if (el("state").textContent === launching) state("Running");
          }, 12000);
          void proc.ended.then(() => {
            if (!stopping && proc.exitCode) {
              log(app.name + " exited with code " + proc.exitCode);
              state("Check session");
            }
          });
          void watch(proc.stderr);
          void watch(proc.stdout);
          panel.close();
        }
      } catch (err) {
        output.textContent = String(err);
      } finally {
        busy = false;
        action.disabled = false;
        button("studio").disabled = false;
      }
    };
    row.append(name, action);
    el("list").append(row);
  }
}
const launch = [
  "export XDG_RUNTIME_DIR=/run/user/1000 GDK_BACKEND=wayland GSK_RENDERER=cairo GTK_A11Y=none LC_ALL=C.UTF-8",
  "export ADW_DISABLE_PORTAL=1 GTK_USE_PORTAL=0 OMARCHY_PATH=/usr/share/omarchy OMARCHY_SHELL_IPC_TIMEOUT=12s",
  'export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display")"',
  "export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/kerndesk-bus",
  "export QT_QPA_PLATFORM=wayland QT_QUICK_BACKEND=software",
  'exec "$@"',
].join("\n");

async function paste(text: string) {
  const guest = vm;
  if (!guest || !ready || stopping) return;
  try {
    const input = new TextEncoder().encode(text);
    if (input.length > 256 * 1024) throw new Error("Paste up to 256 KiB of text at a time.");
    const result = await guest.exec(
      "sh",
      ["-c", launch, "clipboard", "wl-copy", "--type", "text/plain;charset=utf-8"],
      { input, signal: AbortSignal.timeout(5000) },
    );
    if (result.exitCode !== 0) throw new Error("Clipboard unavailable.");
    if (document.activeElement === canvas) await sendKeyChord(guest.evdev, [key.LEFTMETA, key.V]);
  } catch (error) {
    log(String(error));
    state("Paste failed");
  }
}

async function watch(stream: ReadableStream<Uint8Array>, onReady?: () => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const text = decoder.decode(value, { stream: true });
      log(text);
      tail = (tail + text).slice(-500);
      if (onReady && tail.includes("display is ready")) {
        onReady();
        onReady = undefined;
      }
    }
  } catch (error) {
    if (!stopping) log(String(error));
  }
}
async function waitForShell(guest: KernelHandle) {
  try {
    // The bar surface exists before the actual menu plug-in can receive commands.
    const result = await guest.exec("sh", [
      "-c",
      [
        "export OMARCHY_PATH=/usr/share/omarchy XDG_RUNTIME_DIR=/run/user/1000 LC_ALL=C.UTF-8",
        'export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display")"',
        "for n in $(seq 1 90); do",
        '  if omarchy-menu ping 2>/dev/null | grep -q "^ok"; then exit 0; fi',
        "  sleep 1",
        "done",
        "exit 1",
      ].join("\n"),
    ]);
    if (stopping || exited) return;
    if (result.exitCode !== 0) throw new Error("Omarchy shell timed out. Use Ctrl + Alt + D for applications.");
    imageReads.abort();
    if (connection?.imageId) {
      try { localStorage.setItem("kerndesk.warmedImage", connection.imageId); } catch { /* optional cache */ }
    }
    shellReady = true;
    log("Omarchy menu ready");
    if (el("state").textContent === "Starting menu…") state("Running");
  } catch (err) {
    imageReads.abort();
    if (stopping || exited) return;
    log(String(err));
    state("Launcher only");
    button("menu").title = "Search apps (Ctrl + Alt + D)";
  }
  button("menu").disabled = false;
}

async function boot() {
  if (
    !crossOriginIsolated ||
    !window.indexedDB ||
    !("Suspending" in WebAssembly) ||
    !document.createElement("canvas").getContext("webgl2")
  ) {
    throw new Error("Omarchy needs a secure, isolated browser with WebGL 2, WebAssembly JSPI and IndexedDB.");
  }
  const session = await fetch("/api/session");
  if (!session.ok) return location.replace("/");
  const { storageId } = await session.json();
  preference = "kerndesk.desktop." + storageId;
  phase(1, "Opening your Linux disk…");
  connection = await DesktopConnection.open();
  const conn = connection;
  // Never let a suspended writer change the blocks of a later session.
  store = "kerndesk-vm-" + storageId + "-" + crypto.randomUUID();
  const lastKey = preference + ".overlay";
  try {
    const previous = localStorage.getItem(lastKey);
    if (previous?.startsWith("kerndesk-vm-" + storageId + "-")) {
      indexedDB.deleteDatabase("kwdisk:" + previous);
    }
    localStorage.setItem(lastKey, store);
  } catch {
    log("Browser cleanup unavailable.");
  }
  heartbeat = conn.heartbeat((error) => {
    log(String(error));
    state("Connection lost");
  });
  const relay = new URL("/api/vm/wisp", location.href);
  relay.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  relay.searchParams.set("lease", conn.token);
  phase(2, "Booting Arch Linux…");
  const lastImage = "kerndesk.warmedImage";
  let warm = false;
  try { warm = localStorage.getItem(lastImage) === conn.imageId; } catch { /* optional cache */ }
  const network = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (conn.imageId && !warm && !network?.saveData) {
    void warmImage(conn.baseImageUrl(), imageReads.signal, bytes => {
      if (!ready && !stopping) el("hint").textContent = "Linux image · " + Math.floor(bytes / 1048576) + " MiB prepared";
    });
  }
  const width = Math.min(1440, Math.max(1024, Math.round(innerWidth / 8) * 8));
  const height = Math.min(960, Math.max(640, Math.round((width * (innerHeight - 42)) / innerWidth / 8) * 8));
  canvas.style.setProperty("--aspect", String(width / height));
  vm = await createKernel({
    cpus: navigator.hardwareConcurrency >= 8 ? 4 : 2,
    shared: true,
    worker: true,
    memoryMiB: 1536,
    distro: conn.baseImageUrl(),
    display: { width, height },
    gl: { eager: true },
    gpu: true,
    disks: [{ kind: "http", url: conn.diskImageUrl(), persist: store, chunkSize: 262144 }],
    net: { kind: "net", backend: { kind: "wisp", servers: [relay.href], routes: {} } },
    log: (message) => {
      if (/error|failed/i.test(message)) log(message.replaceAll(conn.token, "[session]"));
    },
    onDiskError: (_index, error) => {
      diskError = error;
      report(error);
    },
  });
  if (stopping) return vm.stop();
  detach = attachDisplay(vm, canvas, {
    onScanout() {},
    getSuperAlias: () => "ctrl-alt",
    onPaste: (text) => void paste(text),
  });
  void vm.exited.then(() => {
    exited = true;
    if (!stopping && ready) void studio();
  });
  phase(3, "Starting Hyprland…");
  const process = await vm.spawn("sh", ["-c", desktop, "desktop", hyprland], { pty: false });
  const started = () => {
    if (ready || stopping) return;
    phase(4, "Desktop ready");
    ready = true;
    try {
      localStorage.setItem(preference, "omarchy");
    } catch {
      log("Could not remember desktop preference.");
    }
    el("loading").hidden = true;
    controls(true);
    state("Starting menu…");
    void waitForShell(vm!);
    canvas.focus();
    autoSave = window.setInterval(autosave, 90_000);
  };
  void watch(process.stdout, started);
  void watch(process.stderr);
  const version = await vm.exec("pacman", ["--config", "/dev/null", "-Q", "omarchy", "hyprland", "quickshell"]);
  log(version.stdout + version.stderr);
  // pacman prints installed names even if other requested packages are missing.
  const installed = await vm.exec("pacman", [
    "--config", "/dev/null", "-Qq", ...catalog.map((app) => pkg(app.id)),
  ]);
  const packages = new Set(installed.stdout.split("\n"));
  for (const item of document.querySelectorAll<HTMLButtonElement>("[data-app]")) {
    if (packages.has(pkg(item.dataset.app as AppId))) item.textContent = "Open";
  }
  await process.ended;
  if (!stopping && !exited) throw new Error("Hyprland stopped. Check session details.");
}
appList();
async function desktopAction(command: string, ...args: string[]) {
  canvas.focus();
  if (!vm || stopping) return;
  try {
    const proc = await vm.spawn("sh", ["-c", launch, "action", command, ...args], { pty: false });
    void watch(proc.stdout);
    void watch(proc.stderr);
    void proc.ended.then(() => {
      // Closing Foot in Hyprland may end the terminal with SIGHUP.
      if (proc.exitCode && !stopping && command !== "foot") {
        log(command + " exited with code " + proc.exitCode);
        state("Check session");
      }
    });
  } catch (error) {
    log(String(error));
    state("Check session");
  }
}
button("menu").onclick = () =>
  void (shellReady ? desktopAction("omarchy-menu", "toggle") : desktopAction("fuzzel"));
button("term").onclick = () => void desktopAction("foot", "--app-id=kerndesk-terminal");
button("apps").onclick = () => openPanel(true);
button("details").onclick = () => openPanel();
button("check").onclick = async () => {
  if (!ready || !vm || exited) return;
  button("check").disabled = true;
  try {
    const result = await vm.exec(
      "sh",
      [
        "-c",
        [
          'uname -m; printf "User ID "; id -u; printf "Guest sudo ID "; sudo -n id -u',
          "export XDG_RUNTIME_DIR=/run/user/1000",
          "hyprctl -i 0 monitors | head -2",
          'hyprctl -i 0 layers | grep -E "namespace: omarchy-" | head -12',
          'hyprctl -i 0 clients | grep "class:" | head -12',
          "hyprctl -i 0 configerrors | head -5",
          "df -h /data | tail -1",
          'tail -8 "$XDG_RUNTIME_DIR/kerndesk-omarchy-shell.log" 2>/dev/null',
        ].join("\n"),
      ],
      { signal: AbortSignal.timeout(20_000) },
    );
    el("probe").textContent = (result.stdout + result.stderr).replace(/\x1b\[[0-9;]*m/g, "").slice(0, 1800);
  } catch (err) {
    log(String(err));
  } finally {
    button("check").disabled = false;
  }
};
button("screen").onclick = async () => {
  if (document.fullscreenElement) await document.exitFullscreen();
  else {
    await document.documentElement.requestFullscreen();
    await lockFullscreenKeys();
  }
  canvas.focus();
};
button("save").onclick = () => void save().catch(() => openPanel());
button("studio").onclick = () => void studio();
button("retry").onclick = () => location.reload();
panel.onclose = () => canvas.focus();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) autosave();
});
window.addEventListener("beforeunload", (event) => {
  if (ready && connection) {
    event.preventDefault();
    event.returnValue = true;
  }
});
window.addEventListener("pagehide", () => {
  imageReads.abort();
  void connection?.close().catch(() => {});
});
void boot().catch(async (error) => {
  if (stopping) return;
  if (!ready) {
    await vm?.stop().catch(() => {});
    await release().catch(() => {});
  }
  report(error);
});
