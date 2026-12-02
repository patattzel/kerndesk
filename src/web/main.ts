import "./styles.css";

type CompositorChoice = "auto" | "labwc" | "hyprland";

interface SessionInfo {
  storageId: string;
  name: string;
  sso: boolean;
}

interface RuntimeInfo {
  engine: string;
  omarchyVersion: string;
  omarchyChannel: string;
  compositorDefault: CompositorChoice;
  defaultTheme: string;
  idleTimeoutMinutes: number;
  maxUsers: number;
  sso: boolean;
}

interface ThemeInfo {
  id: string;
  label: string;
  background?: string;
  foreground?: string;
  accent?: string;
}

interface DesktopStatus {
  state: "stopped" | "starting" | "running" | "error";
  username?: string;
  compositor?: CompositorChoice;
  activeCompositor?: "labwc" | "hyprland";
  theme?: string;
  startedAt?: string;
  activeClients?: number;
  error?: string;
  omarchyVersion?: string;
}

const el = {
  topbar: document.getElementById("topbar") as HTMLElement,
  showBarBtn: document.getElementById("show-bar-btn") as HTMLButtonElement,
  hideBarBtn: document.getElementById("hide-bar-btn") as HTMLButtonElement,
  versionBadge: document.getElementById("version-badge") as HTMLElement,
  statusPill: document.getElementById("status-pill") as HTMLElement,
  statusLabel: document.getElementById("status-label") as HTMLElement,
  themeSelect: document.getElementById("theme-select") as HTMLSelectElement,
  compositorSelect: document.getElementById("compositor-select") as HTMLSelectElement,
  fullscreenBtn: document.getElementById("fullscreen-btn") as HTMLButtonElement,
  restartBtn: document.getElementById("restart-btn") as HTMLButtonElement,
  stopBtn: document.getElementById("stop-btn") as HTMLButtonElement,
  userName: document.getElementById("user-name") as HTMLElement,
  logoutForm: document.getElementById("logout-form") as HTMLFormElement,
  desktopFrame: document.getElementById("desktop-frame") as HTMLIFrameElement,
  overlay: document.getElementById("overlay") as HTMLElement,
  authPanel: document.getElementById("auth-panel") as HTMLElement,
  bootPanel: document.getElementById("boot-panel") as HTMLElement,
  bootMessage: document.getElementById("boot-message") as HTMLElement,
  launchPanel: document.getElementById("launch-panel") as HTMLElement,
  launchCompositor: document.getElementById("launch-compositor") as HTMLSelectElement,
  launchTheme: document.getElementById("launch-theme") as HTMLSelectElement,
  launchBtn: document.getElementById("launch-btn") as HTMLButtonElement,
  errorBanner: document.getElementById("error-banner") as HTMLElement,
};

let currentStatus: DesktopStatus = { state: "stopped" };
let userStoppedExplicitly = false;
let busy = false;
let pollTimer: number | null = null;

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
    ...init,
  });
  let data = {} as T;
  try {
    data = (await res.json()) as T;
  } catch {
    // ignore empty responses
  }
  return { ok: res.ok, status: res.status, data };
}

function setPanels(mode: "auth" | "boot" | "launch" | "desktop") {
  el.authPanel.hidden = mode !== "auth";
  el.bootPanel.hidden = mode !== "boot";
  el.launchPanel.hidden = mode !== "launch";
  el.overlay.hidden = mode === "desktop";
  el.desktopFrame.hidden = mode !== "desktop";
}

function setControlsBusy(isBusy: boolean) {
  busy = isBusy;
  el.launchBtn.disabled = isBusy;
  el.restartBtn.disabled = isBusy;
  el.stopBtn.disabled = isBusy || currentStatus.state === "stopped";
  el.compositorSelect.disabled = isBusy;
  el.themeSelect.disabled = isBusy;
}

function mountDesktopFrame(forceReload = false) {
  const target = "/desktop/";
  if (forceReload || !el.desktopFrame.src || !el.desktopFrame.src.endsWith(target)) {
    el.desktopFrame.src = forceReload ? `/desktop/?t=${Date.now()}` : target;
  }
  setPanels("desktop");
  window.setTimeout(() => {
    try {
      el.desktopFrame.focus();
    } catch {
      // ignore focus restrictions
    }
  }, 150);
}

function unmountDesktopFrame() {
  if (el.desktopFrame.src) {
    el.desktopFrame.src = "about:blank";
  }
}

function renderStatus(status: DesktopStatus) {
  currentStatus = status;
  el.statusPill.dataset.state = status.state;

  if (status.omarchyVersion) {
    el.versionBadge.textContent = `Omarchy ${status.omarchyVersion}`;
  }
  if (status.compositor) {
    el.compositorSelect.value = status.compositor;
    el.launchCompositor.value = status.compositor;
  }
  if (status.theme) {
    if ([...el.themeSelect.options].some(opt => opt.value === status.theme)) {
      el.themeSelect.value = status.theme;
      el.launchTheme.value = status.theme;
    }
  }

  switch (status.state) {
    case "running": {
      const wm = status.activeCompositor === "hyprland" ? "Hyprland" : "Studio · 60 FPS";
      el.statusLabel.textContent = `Running (${wm})`;
      el.errorBanner.hidden = true;
      mountDesktopFrame(false);
      break;
    }
    case "starting":
      el.statusLabel.textContent = "Starting…";
      el.bootMessage.textContent = "Starting your isolated Omarchy 4.6 desktop…";
      setPanels("boot");
      break;
    case "error":
      el.statusLabel.textContent = "Error";
      unmountDesktopFrame();
      el.errorBanner.textContent = status.error || "Desktop session failed to start.";
      el.errorBanner.hidden = false;
      setPanels("launch");
      break;
    default:
      el.statusLabel.textContent = "Stopped";
      unmountDesktopFrame();
      el.errorBanner.hidden = true;
      setPanels("launch");
      break;
  }

  setControlsBusy(busy);
}

function populateThemes(themes: ThemeInfo[], selected?: string) {
  for (const select of [el.themeSelect, el.launchTheme]) {
    select.innerHTML = "";
    for (const theme of themes) {
      const option = document.createElement("option");
      option.value = theme.id;
      option.textContent = theme.label;
      select.appendChild(option);
    }
    if (selected && themes.some(t => t.id === selected)) {
      select.value = selected;
    }
  }
}

async function startDesktop(compositor?: CompositorChoice, theme?: string) {
  userStoppedExplicitly = false;
  setControlsBusy(true);
  el.statusPill.dataset.state = "starting";
  el.statusLabel.textContent = "Starting…";
  el.bootMessage.textContent = "Starting your isolated Omarchy 4.6 desktop…";
  setPanels("boot");

  try {
    const res = await fetchJson<DesktopStatus>("/api/desktop/start", {
      method: "POST",
      body: JSON.stringify({
        compositor: compositor ?? (el.launchCompositor.value as CompositorChoice),
        theme: theme ?? el.launchTheme.value,
      }),
    });
    if (res.status === 401) {
      el.topbar.hidden = true;
      setPanels("auth");
      return;
    }
    renderStatus(res.data);
    if (res.data.state === "running") {
      mountDesktopFrame(true);
    }
  } catch (err) {
    renderStatus({
      state: "error",
      error: err instanceof Error ? err.message : "Network error while starting desktop.",
    });
  } finally {
    setControlsBusy(false);
  }
}

async function restartDesktop(compositor?: CompositorChoice, theme?: string) {
  userStoppedExplicitly = false;
  setControlsBusy(true);
  unmountDesktopFrame();
  el.statusPill.dataset.state = "starting";
  el.statusLabel.textContent = "Restarting…";
  el.bootMessage.textContent = "Restarting your Omarchy 4.6 desktop session…";
  setPanels("boot");

  try {
    const res = await fetchJson<DesktopStatus>("/api/desktop/restart", {
      method: "POST",
      body: JSON.stringify({
        compositor: compositor ?? (el.compositorSelect.value as CompositorChoice),
        theme: theme ?? el.themeSelect.value,
      }),
    });
    renderStatus(res.data);
    if (res.data.state === "running") {
      mountDesktopFrame(true);
    }
  } catch (err) {
    renderStatus({
      state: "error",
      error: err instanceof Error ? err.message : "Failed to restart desktop.",
    });
  } finally {
    setControlsBusy(false);
  }
}

async function stopDesktop() {
  userStoppedExplicitly = true;
  setControlsBusy(true);
  try {
    unmountDesktopFrame();
    const res = await fetchJson<DesktopStatus>("/api/desktop/stop", { method: "POST" });
    renderStatus(res.data);
  } finally {
    setControlsBusy(false);
  }
}

async function switchTheme(theme: string) {
  el.themeSelect.value = theme;
  el.launchTheme.value = theme;
  try {
    await fetchJson<DesktopStatus>("/api/desktop/theme", {
      method: "POST",
      body: JSON.stringify({ theme }),
    });
  } catch {
    // non-fatal
  }
}

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      const nav = navigator as Navigator & {
        keyboard?: { lock?: (keys?: string[]) => Promise<void>; unlock?: () => void };
      };
      if (nav.keyboard?.lock) {
        await nav.keyboard.lock().catch(() => {});
      }
    } else {
      await document.exitFullscreen();
    }
  } catch {
    // ignore fullscreen denials on Safari iOS
  }
}

function wireEvents() {
  el.launchBtn.addEventListener("click", () => {
    void startDesktop(
      el.launchCompositor.value as CompositorChoice,
      el.launchTheme.value,
    );
  });

  el.restartBtn.addEventListener("click", () => {
    void restartDesktop(
      el.compositorSelect.value as CompositorChoice,
      el.themeSelect.value,
    );
  });

  el.stopBtn.addEventListener("click", () => {
    void stopDesktop();
  });

  el.themeSelect.addEventListener("change", () => {
    void switchTheme(el.themeSelect.value);
  });

  el.launchTheme.addEventListener("change", () => {
    el.themeSelect.value = el.launchTheme.value;
  });

  el.compositorSelect.addEventListener("change", () => {
    const next = el.compositorSelect.value as CompositorChoice;
    el.launchCompositor.value = next;
    if (currentStatus.state === "running") {
      void restartDesktop(next, el.themeSelect.value);
    }
  });

  el.fullscreenBtn.addEventListener("click", () => {
    void toggleFullscreen();
  });

  el.hideBarBtn.addEventListener("click", () => {
    el.topbar.hidden = true;
    el.showBarBtn.hidden = false;
  });

  el.showBarBtn.addEventListener("click", () => {
    el.topbar.hidden = false;
    el.showBarBtn.hidden = true;
  });

  document.addEventListener("fullscreenchange", () => {
    el.fullscreenBtn.textContent = document.fullscreenElement ? "Exit Fullscreen" : "Fullscreen";
  });
}

async function pollStatus() {
  if (busy) return;
  try {
    const res = await fetchJson<DesktopStatus>("/api/desktop/status");
    if (res.status === 401) {
      el.topbar.hidden = true;
      el.showBarBtn.hidden = true;
      unmountDesktopFrame();
      setPanels("auth");
      return;
    }
    if (res.ok && res.data.state !== currentStatus.state) {
      renderStatus(res.data);
    }
  } catch {
    // transient network hiccup; keep iframe alive
  }
}

async function init() {
  wireEvents();

  const [runtimeRes, sessionRes] = await Promise.all([
    fetchJson<RuntimeInfo>("/api/runtime"),
    fetchJson<SessionInfo>("/api/session"),
  ]);

  if (runtimeRes.ok && runtimeRes.data.omarchyVersion) {
    el.versionBadge.textContent = `Omarchy ${runtimeRes.data.omarchyVersion}`;
  }

  if (!sessionRes.ok) {
    el.topbar.hidden = true;
    el.showBarBtn.hidden = true;
    setPanels("auth");
    return;
  }

  const session = sessionRes.data;
  el.topbar.hidden = false;
  el.userName.textContent = session.name;
  el.logoutForm.hidden = !session.sso;

  const [themesRes, statusRes] = await Promise.all([
    fetchJson<{ themes: ThemeInfo[] }>("/api/desktop/themes"),
    fetchJson<DesktopStatus>("/api/desktop/status"),
  ]);

  const defaultTheme = statusRes.data.theme || runtimeRes.data?.defaultTheme || "tokyo-night";
  if (themesRes.ok && Array.isArray(themesRes.data.themes) && themesRes.data.themes.length > 0) {
    populateThemes(themesRes.data.themes, defaultTheme);
  } else {
    populateThemes([{ id: "tokyo-night", label: "Tokyo Night" }], "tokyo-night");
  }

  if (statusRes.ok) {
    renderStatus(statusRes.data);
    // Auto-start cleanly on visit so opening KernDesk lands straight in Omarchy 4.6 like a web app.
    if (statusRes.data.state === "stopped" && !userStoppedExplicitly) {
      await startDesktop(
        statusRes.data.compositor ?? runtimeRes.data?.compositorDefault ?? "auto",
        defaultTheme,
      );
    }
  } else {
    renderStatus({ state: "stopped" });
  }

  pollTimer = window.setInterval(() => {
    void pollStatus();
  }, 15_000);
}

window.addEventListener("beforeunload", () => {
  if (pollTimer !== null) window.clearInterval(pollTimer);
});

void init();
