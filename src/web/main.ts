import type { KernelHandle } from "unkernel/web";
import { attachDisplay } from "./display.js";
import { attachHostedDisplay, DesktopConnection, type Runtime } from "./cloud-desktop.js";
import { boot, type Session } from "./guest.js";
import { hyprland, omarchy, openbox, type DesktopProfile } from "./profiles.js";
import { createTerminal } from "./terminal.js";
import "./styles.css";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const profileSelect = element<HTMLSelectElement>("desktop-profile");
const start = element<HTMLButtonElement>("start");
const stop = element<HTMLButtonElement>("stop");
const probe = element<HTMLButtonElement>("probe");
const toggle = element<HTMLButtonElement>("terminal-toggle");
const panel = element("terminal-panel");
const canvas = element<HTMLCanvasElement>("canvas");
const status = element("status");
const displayMessage = element("display-message");
const terminal = createTerminal(element("terminal"));
let vm: KernelHandle | undefined;
let runtime: Runtime = { mode: "browser", storage: "local" };
let stopHosted: (() => Promise<void>) | undefined;
const profiles = new Map([["openbox", openbox], ["hyprland", hyprland], ["omarchy", omarchy]]);
const selectedProfile = () => profiles.get(profileSelect.value) ?? openbox;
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

async function runBrowserDesktop(user: Session, profile: DesktopProfile, connection?: DesktopConnection) {
  status.textContent = "Booting Linux in this browser…";
  let diskError = "";
  const guest = await boot(profile, user, terminal.line, error => {
    diskError = `Disk write failed: ${String(error)}`;
    report(diskError);
  }, connection);
  const current = guest.vm;
  vm = current;
  const heartbeat = connection?.heartbeat(error => {
    diskError = String(error);
    void current.stop({ code: 1, reason: diskError });
  });
  let detachDisplay: (() => void) | undefined;
  let readinessTimeout: number | undefined;
  try {
    const disk = guest.localDisk;
    if (!connection && !disk?.persistent) throw new Error(disk?.notice ?? "The browser could not open a persistent desktop disk.");
    let seenScanout = false;
    let desktopReady = false;
    const revealDesktop = () => {
      if (!seenScanout || !desktopReady || !canvas.hidden || shuttingDown) return;
      clearTimeout(readinessTimeout);
      canvas.hidden = false;
      displayMessage.hidden = true;
      status.textContent = diskError || `Desktop running locally · ${guest.backend === "server" ? "Cloudron" : guest.backend === "opfs" ? "OPFS" : "IndexedDB"} storage`;
      probe.disabled = false;
    };
    detachDisplay = attachDisplay(current, canvas, () => {
      seenScanout = true;
      revealDesktop();
    });
    stop.disabled = false;
    status.textContent = profile.prepareMessage;
    showTerminal(true);
    const installer = await current.spawn("sh", ["-c", profile.desktopScript, "kerndesk", "--install"], { pty: false });
    const [, , result] = await Promise.all([terminal.read(installer.stdout), terminal.read(installer.stderr), installer.ended]);
    if (shuttingDown) {
      await current.exited;
      return;
    }
    if (result.type !== "exit" || result.code !== 0) throw new Error("Desktop package installation failed. See the terminal for details.");

    status.textContent = `Starting ${profile.name} and waiting for a GPU frame…`;
    const desktop = await current.spawn("sh", ["-c", profile.desktopScript], { pty: false });
    const readinessFailure = new Promise<never>((_resolve, reject) => {
      readinessTimeout = window.setTimeout(() => reject(new Error("The desktop did not present a GPU frame. See the terminal for details.")), 90_000);
    });
    const readDesktop = async () => {
      const decoder = new TextDecoder();
      let output = "";
      for await (const chunk of desktop.stdout) {
        const message = decoder.decode(chunk, { stream: true });
        terminal.line(message.trimEnd());
        output = (output + message).slice(-512);
        if (output.includes(profile.readyMessage)) {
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
      await Promise.race([current.exited, desktopEnd, readinessFailure]);
    } catch (error) {
      if (!shuttingDown) throw error;
    }
    if (shuttingDown) {
      const exit = await current.exited;
      status.textContent = diskError || (exit.code === 0 ? "Desktop shut down." : `Desktop stopped: ${exit.reason}`);
    } else {
      throw new Error(diskError || "The Linux desktop exited. See the terminal for details.");
    }
  } finally {
    // Keep the lease alive until the VM has stopped sending writes.
    clearTimeout(readinessTimeout);
    detachDisplay?.();
    if (!shuttingDown) await current.stop();
    else await current.exited;
    heartbeat?.();
  }
}

async function runHostedDesktop(connection: DesktopConnection) {
  status.textContent = "Starting Omarchy on Cloudron…";
  stop.disabled = false;
  let timer = 0;
  let detach: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("The Cloudron desktop did not present a frame.")), 180_000);
      detach = attachHostedDisplay(connection, canvas, () => {
        if (shuttingDown) return;
        clearTimeout(timer);
        canvas.hidden = false;
        displayMessage.hidden = true;
        status.textContent = "Desktop running on Cloudron · Cloudron storage";
      }, error => {
        if (!shuttingDown) reject(error);
      });
      stopHosted = async () => {
        shuttingDown = true;
        stop.disabled = true;
        detach?.();
        status.textContent = "Shutting down and saving the Cloudron disk…";
        try {
          status.textContent = await connection.close() ? "Desktop shut down." : "Cloudron stopped the guest before a clean shutdown.";
          resolve();
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    clearTimeout(timer);
    detach?.();
    stopHosted = undefined;
  }
}

async function run(user: Session, profile: DesktopProfile) {
  if (active) return;
  active = true;
  profileSelect.disabled = true;
  start.disabled = true;
  terminal.reset();
  let connection: DesktopConnection | undefined;
  try {
    if (runtime.storage === "server") {
      status.textContent = "Opening your Cloudron disk…";
      connection = await DesktopConnection.open();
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
    if (connection) await connection.close().catch(report);
    vm = undefined;
    active = false;
    shuttingDown = false;
    profileSelect.disabled = runtime.storage === "server";
    start.disabled = false;
    stop.disabled = true;
    probe.disabled = true;
    canvas.hidden = true;
    displayMessage.hidden = false;
  }
}

async function shutdown(profile: DesktopProfile) {
  const current = vm;
  if (!current) return;
  shuttingDown = true;
  stop.disabled = true;
  probe.disabled = true;
  status.textContent = runtime.storage === "server" ? "Shutting down and saving the Cloudron disk…" : "Shutting down and saving the browser disk…";
  const deadline = AbortSignal.timeout(profile.shutdownTimeoutMs);
  // The guest's poweroff script syncs/unmounts the ext4 disk before exiting.
  const poweroff = current.exec("sudo", ["poweroff"], { signal: deadline }).catch(() => {});
  const expired = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
  const outcome = await Promise.race([current.exited, expired]);
  if (!outcome) await current.stop({ code: 1, reason: "guest shutdown timed out" });
  await poweroff;
}

async function checkGraphics(profile: DesktopProfile) {
  const current = vm;
  if (!current) return;
  probe.disabled = true;
  showTerminal(true);
  const result = await current.exec("sh", profile.graphicsProbe, {
    signal: AbortSignal.timeout(25_000),
  });
  terminal.line(result.stdout);
  if (result.stderr) terminal.line(result.stderr);
  if (vm === current && !shuttingDown) probe.disabled = false;
}

function updateProfileLabel() {
  const profile = selectedProfile();
  displayMessage.textContent = `${profile.distribution} · ${profile.name}`;
}

profileSelect.onchange = () => {
  updateProfileLabel();
  status.textContent = "Ready to start.";
};
toggle.onclick = () => showTerminal(Boolean(panel.hidden));
stop.onclick = () => void (stopHosted ? stopHosted() : shutdown(selectedProfile())).catch(report);
probe.onclick = () => void checkGraphics(selectedProfile()).catch(error => {
  if (!shuttingDown && vm) {
    report(error);
    probe.disabled = false;
  }
});
void session().then(async user => {
  if (!user) {
    element("sign-in").hidden = false;
    status.textContent = "Sign in to start your desktop.";
    return;
  }
  const settings = await fetch("/api/runtime", { cache: "no-store" });
  if (!settings.ok) throw new Error("KernDesk could not load its runtime configuration.");
  runtime = await settings.json();
  if (runtime.storage === "server") profileSelect.value = "omarchy";
  if (runtime.mode === "cloudron") {
    probe.hidden = true;
    toggle.hidden = true;
  }
  element("profile").textContent = user.name;
  const logout = element<HTMLFormElement>("sign-out");
  logout.hidden = !user.sso;
  logout.onsubmit = event => {
    if (!active) return;
    event.preventDefault();
    status.textContent = "Shut down the desktop before signing out.";
  };
  updateProfileLabel();
  status.textContent = "Ready to start.";
  profileSelect.disabled = runtime.storage === "server";
  start.disabled = false;
  start.onclick = () => void run(user, selectedProfile());
}).catch(report);
