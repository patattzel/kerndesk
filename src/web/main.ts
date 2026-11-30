import type { WorkerKernel } from "unkernel/web";
import { attachDisplay } from "./display.js";
import { boot, type Session } from "./guest.js";
import { createTerminal } from "./terminal.js";
import "./styles.css";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const start = element<HTMLButtonElement>("start");
const stop = element<HTMLButtonElement>("stop");
const probe = element<HTMLButtonElement>("probe");
const toggle = element<HTMLButtonElement>("terminal-toggle");
const panel = element("terminal-panel");
const canvas = element<HTMLCanvasElement>("canvas");
const status = element("status");
const displayMessage = element("display-message");
const terminal = createTerminal(element("terminal"));
let vm: WorkerKernel | undefined;
let active = false;
let shuttingDown = false;

function showTerminal(visible: boolean) {
  panel.hidden = !visible;
  toggle.setAttribute("aria-expanded", String(visible));
  if (visible) terminal.fit();
}

function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  status.textContent = message;
  terminal.line(message);
  showTerminal(true);
}

async function session(): Promise<Session | null> {
  const response = await fetch("/api/session", { cache: "no-store" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("KernDesk could not load your session.");
  return response.json();
}

async function run(user: Session) {
  if (active) return;
  active = true;
  start.disabled = true;
  terminal.reset();
  try {
    const lockManager = navigator.locks;
    if (!lockManager) throw new Error("This browser cannot lock the desktop disk.");
    await lockManager.request(`kerndesk:${user.storageId}`, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("This desktop is already open in another tab.");
      status.textContent = "Booting Linux in this browser…";
      let diskError = "";
      const guest = await boot(user, terminal.line, error => {
        diskError = `Disk write failed: ${String(error)}`;
        report(diskError);
      });
      const current = guest.vm;
      vm = current;
      let detachDisplay: (() => void) | undefined;
      try {
        const disk = current.disks[0];
        if (!disk?.persistent) throw new Error(disk?.notice ?? "The browser could not open a persistent desktop disk.");
        let seenScanout = false;
        let desktopReady = false;
        const revealDesktop = () => {
          if (!seenScanout || !desktopReady || !canvas.hidden) return;
          canvas.hidden = false;
          displayMessage.hidden = true;
          status.textContent = diskError || `Desktop running locally · ${guest.backend === "opfs" ? "OPFS" : "IndexedDB"} storage`;
          probe.disabled = false;
        };
        detachDisplay = attachDisplay(current, canvas, () => {
          seenScanout = true;
          revealDesktop();
        });
        stop.disabled = false;
        status.textContent = "Preparing the Debian desktop. The first boot installs packages…";
        showTerminal(true);
        const installer = await current.spawn("sh", ["-c", guest.desktopScript, "kerndesk", "--install"], { pty: false });
        const [, , result] = await Promise.all([terminal.read(installer.stdout), terminal.read(installer.stderr), installer.ended]);
        if (shuttingDown) {
          await current.exited;
          return;
        }
        if (result.type !== "exit" || result.code !== 0) throw new Error("Desktop package installation failed. See the terminal for details.");

        const desktop = await current.spawn("sh", ["-c", guest.desktopScript], { pty: false });
        const readDesktop = async () => {
          const decoder = new TextDecoder();
          let output = "";
          for await (const chunk of desktop.stdout) {
            const message = decoder.decode(chunk, { stream: true });
            terminal.line(message.trimEnd());
            output = (output + message).slice(-512);
            if (output.includes("KernDesk Xorg display is ready")) {
              desktopReady = true;
              revealDesktop();
            }
          }
        };
        void terminal.connect(current).catch(error => {
          if (!shuttingDown && vm === current) terminal.line(String(error));
        });
        const desktopEnd = Promise.all([readDesktop(), terminal.read(desktop.stderr), desktop.ended]);
        try {
          await Promise.race([current.exited, desktopEnd]);
        } catch (error) {
          if (!shuttingDown) throw error;
        }
        if (shuttingDown) {
          const exit = await current.exited;
          status.textContent = diskError || (exit.code === 0 ? "Desktop shut down." : `Desktop stopped: ${exit.reason}`);
        } else {
          throw new Error("The Linux desktop exited. See the terminal for details.");
        }
      } finally {
        detachDisplay?.();
        if (!shuttingDown) await current.stop();
        else await current.exited;
      }
    });
  } catch (error) {
    if (shuttingDown) status.textContent = "Desktop stopped during startup.";
    else report(error);
  } finally {
    vm = undefined;
    active = false;
    shuttingDown = false;
    start.disabled = false;
    stop.disabled = true;
    probe.disabled = true;
    canvas.hidden = true;
    displayMessage.hidden = false;
  }
}

async function shutdown() {
  const current = vm;
  if (!current) return;
  shuttingDown = true;
  stop.disabled = true;
  probe.disabled = true;
  status.textContent = "Shutting down and saving the browser disk…";
  const deadline = AbortSignal.timeout(20_000);
  // The guest's poweroff script syncs/unmounts the ext4 disk before exiting.
  const poweroff = current.exec("sudo", ["poweroff"], { signal: deadline }).catch(() => {});
  const expired = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
  const outcome = await Promise.race([current.exited, expired]);
  if (!outcome) await current.stop({ code: 1, reason: "guest shutdown timed out" });
  await poweroff;
}

async function checkGraphics() {
  const current = vm;
  if (!current) return;
  probe.disabled = true;
  showTerminal(true);
  const result = await current.exec("sh", ["-c",
    "uname -m; ls -l /dev/dri; eglinfo -B -p gbm 2>&1; DISPLAY=:0 glxinfo -B; grep 'glamor X acceleration' /var/log/Xorg.0.log"], {
    signal: AbortSignal.timeout(25_000),
  });
  terminal.line(result.stdout);
  if (result.stderr) terminal.line(result.stderr);
  if (vm === current && !shuttingDown) probe.disabled = false;
}

toggle.onclick = () => showTerminal(Boolean(panel.hidden));
stop.onclick = () => void shutdown().catch(report);
probe.onclick = () => void checkGraphics().catch(error => {
  if (!shuttingDown && vm) {
    report(error);
    probe.disabled = false;
  }
});
void session().then(user => {
  if (!user) {
    element("sign-in").hidden = false;
    status.textContent = "Sign in to start your desktop.";
    return;
  }
  element("profile").textContent = user.name;
  const logout = element<HTMLFormElement>("sign-out");
  logout.hidden = !user.sso;
  logout.onsubmit = event => {
    if (!active) return;
    event.preventDefault();
    status.textContent = "Shut down the desktop before signing out.";
  };
  status.textContent = "Ready to start.";
  start.disabled = false;
  start.onclick = () => void run(user);
}).catch(report);
