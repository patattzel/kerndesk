import "./omarchy.css";
import { createKernel, type KernelHandle } from "unkernel/web";
import desktop from "../guest/omarchy/desktop.sh?raw";
import { catalog, type AppId } from "../server/catalog-data.js";
import { CloudOverlaySyncer, DesktopConnection } from "./cloud-desktop.js";
import { attachDisplay, lockFullscreenKeys, sendKeyChord, LINUX_KEY as key } from "./display.js";

const el = (id: string) => document.getElementById(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const canvas = document.querySelector("canvas")!;
const panel = document.querySelector("dialog")!;
const syncer = new CloudOverlaySyncer();
let vm: KernelHandle | undefined;
let connection: DesktopConnection | undefined;
let store = "";
let ready = false;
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
const state = (msg: string) => { el("state").textContent = msg; };
function phase(step: number, msg: string) {
  document.querySelector("progress")!.value = step;
  el("phase").textContent = msg;
  log(msg);
}
function controls(enabled: boolean) {
  for (const id of ["term", "menu", "apps", "save"]) button(id).disabled = !enabled;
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
  saveJob = syncer.sync(store, conn, {
    clearAfterSync: exited,
    withQuiesce: async capture => {
      if (!exited) await current.sync({ timeout: 20_000 });
      return capture();
    },
  }).then(({bytesSynced}) => {
    const now = new Date().toLocaleTimeString();
    log("Saved " + bytesSynced + " bytes at " + now);
    state("Saved " + now);
  }).catch(error => {
    state("Save failed");
    log(String(error));
    throw error;
  }).finally(() => {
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
  clearInterval(autoSave);
  heartbeat?.();
  detach?.();
  await connection?.close();
  connection = undefined;
}
async function studio() {
  if (busy || stopping) return;
  stopping = true;
  controls(false);
  button("studio").disabled = true;
  try {
    if (ready && vm) {
      el("loading").hidden = false;
      phase(3, "Saving your disk…");
      await saveJob;
      if (!exited) {
        await save();
        phase(4, "Shutting down Linux…");
        const signal = AbortSignal.timeout(25_000);
        void vm.exec("sudo", ["-n", "poweroff"], { signal }).catch(() => {});
        await Promise.race([vm.exited, new Promise<void>(resolve =>
          signal.addEventListener("abort", () => resolve(), { once: true }))]);
        if (!exited) await vm.stop();
        exited = true;
      }
      await save();
    } else if (vm) await vm.stop();
    await release();
    if (preference) localStorage.setItem(preference, "studio");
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
function appList() {
  const pkg = (id: AppId) => id === "omadesign" ? "omadesign-bin" : id;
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
          const result = await vm.exec("sudo", ["-n", "pacman", "-Sy", "--needed", "--noconfirm", pkg(app.id)]);
          output.textContent = (result.stdout + result.stderr).slice(-1200);
          if (result.exitCode !== 0) return;
          action.textContent = "Open";
          await saveJob;
          await save();
          output.textContent = app.name + " installed and saved.";
        } else {
          const proc = await vm.spawn("sh", ["-c", launch, "launch", app.id, ...(app.id === "hype" ? ["open"] : [])], { pty: false });
          void watch(proc.stderr);
          void watch(proc.stdout);
          panel.close();
        }
      } catch (err) { output.textContent = String(err); }
      finally { busy = false; action.disabled = false; button("studio").disabled = false; }
    };
    row.append(name, action);
    el("list").append(row);
  }
}
const launch = [
  'export XDG_RUNTIME_DIR=/run/user/1000 GDK_BACKEND=wayland GSK_RENDERER=cairo GTK_A11Y=none',
  'export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display")"',
  'export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/kerndesk-bus',
  'export QT_QPA_PLATFORM=wayland QT_QUICK_BACKEND=software',
  'exec "$@"',
].join("\n");

async function watch(stream: ReadableStream<Uint8Array>, onReady?: () => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return;
      const text = decoder.decode(value, { stream: true });
      log(text);
      tail = (tail + text).slice(-500);
      if (onReady && tail.includes("display is ready")) {
        onReady();
        onReady = undefined;
      }
    }
  } catch (error) { if (!stopping) log(String(error)); }
}
async function boot() {
  if (!crossOriginIsolated || !window.indexedDB || !("Suspending" in WebAssembly) ||
      !document.createElement("canvas").getContext("webgl2")) {
    throw new Error("Omarchy needs a secure, isolated browser with WebGL 2, WebAssembly JSPI and IndexedDB.");
  }
  const session = await fetch("/api/session");
  if (!session.ok) return location.replace("/");
  const { storageId } = await session.json();
  preference = "kerndesk.desktop." + storageId;
  phase(1, "Opening your Linux disk…");
  connection = await DesktopConnection.open();
  const conn = connection;
  store = "kerndesk-vm-" + storageId;
  heartbeat = conn.heartbeat(error => { log(String(error)); state("Connection lost"); });
  const relay = new URL("/api/vm/wisp", location.href);
  relay.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  relay.searchParams.set("lease", conn.token);
  phase(2, "Booting Arch Linux…");
  const width = Math.min(1440, Math.max(1024, Math.round(innerWidth / 8) * 8));
  const height = Math.min(960, Math.max(640, Math.round(width * (innerHeight - 42) / innerWidth / 8) * 8));
  canvas.style.setProperty("--aspect", String(width / height));
  vm = await createKernel({
    cpus: 2, shared: true, worker: true, memoryMiB: 1536,
    distro: new URL("/api/vm/omarchy.erofs", location.href).href,
    display: {width, height}, gl: {eager: true}, gpu: true,
    disks: [{ kind: "http", url: conn.diskImageUrl(), persist: store, chunkSize: 262144 }],
    net: { kind: "net", backend: { kind: "wisp", servers: [relay.href], routes: {} } },
    log: message => { if (/error|failed/i.test(message)) log(message.replaceAll(conn.token, "[session]")); },
    onDiskError: (_index, error) => report(error),
  });
  if (stopping) return vm.stop();
  detach = attachDisplay(vm, canvas, { onScanout() {}, getSuperAlias: () => "ctrl-alt" });
  void vm.exited.then(() => {
    exited = true;
    if (!stopping && ready) void studio();
  });
  const version = await vm.exec("sh", ["-c", desktop, "desktop", "--install"]);
  log(version.stdout + version.stderr);
  if (version.exitCode) throw new Error("Linux could not mount your persistent disk.");
  phase(3, "Starting Hyprland…");
  const process = await vm.spawn("sh", ["-c", desktop], {pty:false});
  const started = () => {
    if (ready || stopping) return;
    phase(4, "Desktop ready");
    ready = true;
    localStorage.setItem(preference, "omarchy");
    el("loading").hidden = true;
    controls(true);
    state("Running");
    canvas.focus();
    autoSave = window.setInterval(autosave, 90_000);
  };
  void watch(process.stdout, started);
  void watch(process.stderr);
  const installed = await vm.exec("pacman", ["--config", "/dev/null", "-Qq"]);
  for (const item of document.querySelectorAll<HTMLButtonElement>("[data-app]")) {
    if (installed.stdout.split("\n").includes(item.dataset.app === "omadesign" ? "omadesign-bin" : item.dataset.app!)) item.textContent = "Open";
  }
  await process.ended;
  if (!stopping && !exited) throw new Error("Hyprland stopped. Check session details.");
}
appList();
button("menu").onclick = () => { canvas.focus(); void sendKeyChord(vm?.evdev, [key.LEFTMETA, key.SPACE]); };
button("term").onclick = () => { canvas.focus(); void sendKeyChord(vm?.evdev, [key.LEFTMETA, key.ENTER]); };
button("apps").onclick = () => openPanel(true);
button("details").onclick = () => openPanel();
button("screen").onclick = async () => {
  if (document.fullscreenElement) await document.exitFullscreen();
  else { await document.documentElement.requestFullscreen(); await lockFullscreenKeys(); }
  canvas.focus();
};
button("save").onclick = () => void save().catch(() => openPanel());
button("studio").onclick = () => void studio();
button("retry").onclick = () => location.reload();
panel.onclose = () => canvas.focus();
document.addEventListener("visibilitychange", () => { if (document.hidden) autosave(); });
window.addEventListener("beforeunload", event => {
  if (ready && connection) { event.preventDefault(); event.returnValue = true; }
});
window.addEventListener("pagehide", () => { void connection?.close().catch(() => {}); });
void boot().catch(async error => {
  if (stopping) return;
  if (!ready) {
    await vm?.stop().catch(() => {});
    await release().catch(() => {});
  }
  report(error);
});
