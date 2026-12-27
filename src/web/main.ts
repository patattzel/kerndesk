import { wireCatalog } from "./catalog.js";
import "./styles.css";
import { studioOwner } from "./studio-owner.js";

type CompositorChoice = "auto" | "labwc" | "hyprland";
type TokenScope = "read" | "exec" | "full";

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
  activeDisplays?: number;
  error?: string;
  omarchyVersion?: string;
}

interface ApiTokenSummary {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

const el = {
  apps: document.getElementById("apps-btn") as HTMLButtonElement,
  catalog: document.getElementById("catalog") as HTMLDialogElement,
  menu: document.getElementById("session-menu") as HTMLElement,
  menuButton: document.getElementById("session-btn") as HTMLButtonElement,
  fallback: document.getElementById("fallback-note") as HTMLElement,
  notice: document.getElementById("notice") as HTMLElement,
  topbar: document.getElementById("topbar") as HTMLElement,
  showBarBtn: document.getElementById("show-bar-btn") as HTMLButtonElement,
  hideBarBtn: document.getElementById("hide-bar-btn") as HTMLButtonElement,
  versionBadge: document.getElementById("version-badge") as HTMLElement,
  statusPill: document.getElementById("status-pill") as HTMLElement,
  statusLabel: document.getElementById("status-label") as HTMLElement,
  themeSelect: document.getElementById("theme-select") as HTMLSelectElement,
  compositorSelect: document.getElementById("compositor-select") as HTMLSelectElement,
  apiBtn: document.getElementById("api-btn") as HTMLButtonElement,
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
  apiModal: document.getElementById("api-modal") as HTMLElement,
  apiCloseBtn: document.getElementById("api-close-btn") as HTMLButtonElement,
  apiError: document.getElementById("api-error") as HTMLElement,
  tokenForm: document.getElementById("token-form") as HTMLFormElement,
  tokenNameInput: document.getElementById("token-name-input") as HTMLInputElement,
  tokenScopeSelect: document.getElementById("token-scope-select") as HTMLSelectElement,
  tokenTtlSelect: document.getElementById("token-ttl-select") as HTMLSelectElement,
  tokenCreateBtn: document.getElementById("token-create-btn") as HTMLButtonElement,
  tokenCreatedBox: document.getElementById("token-created-box") as HTMLElement,
  tokenCreatedValue: document.getElementById("token-created-value") as HTMLElement,
  copyTokenBtn: document.getElementById("copy-token-btn") as HTMLButtonElement,
  tokenList: document.getElementById("token-list") as HTMLElement,
  mcpSnippet: document.getElementById("mcp-snippet") as HTMLElement,
  rakazoSnippet: document.getElementById("rakazo-snippet") as HTMLElement,
  copyMcpBtn: document.getElementById("copy-mcp-btn") as HTMLButtonElement,
  copyRakazoBtn: document.getElementById("copy-rakazo-btn") as HTMLButtonElement,
};

let currentStatus: DesktopStatus = { state: "stopped" };
let themesById = new Map<string, ThemeInfo>();
let noticeTimer: number | undefined;
let pollGeneration = 0;

function notify(message: string) {
  el.menu.hidePopover();
  el.notice.textContent = message;
  el.notice.hidden = false;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { el.notice.hidden = true; }, 5500);
}

function matchDesktopTheme(id: string) {
  const theme = themesById.get(id);
  for (const [key, color] of [["bg", theme?.background], ["fg", theme?.foreground]] as const) {
    if (color && /^#[0-9a-f]{6}$/i.test(color)) el.topbar.style.setProperty("--desk-" + key, color);
    else el.topbar.style.removeProperty("--desk-" + key);
  }
}
let owner: ReturnType<typeof studioOwner> | undefined;
let paused = false;
let streamWatch: MutationObserver | undefined;
let busy = false;
let pollTimer: number | null = null;
let lastMintedToken: string | null = null;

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

function setPanels(mode: "auth" | "boot" | "launch" | "desktop" | "paused") {
  document.getElementById("paused-panel")!.hidden = mode !== "paused";
  el.authPanel.hidden = mode !== "auth";
  el.bootPanel.hidden = mode !== "boot";
  el.launchPanel.hidden = mode !== "launch";
  el.overlay.hidden = mode === "desktop";
  el.desktopFrame.hidden = mode !== "desktop";
}

function setControlsBusy(isBusy: boolean) {
  if (isBusy && !busy) pollGeneration++;
  busy = isBusy;
  el.launchBtn.disabled = isBusy;
  el.apps.disabled = isBusy || currentStatus.state !== "running";
  if (el.apps.disabled && el.catalog.open) el.catalog.close();
  (document.getElementById("reconnect-btn") as HTMLButtonElement).disabled = isBusy || currentStatus.state !== "running";
  el.restartBtn.disabled = isBusy || currentStatus.state !== "running";
  el.stopBtn.disabled = isBusy || currentStatus.state === "stopped";
  el.compositorSelect.disabled = isBusy || currentStatus.state !== "running";
  el.themeSelect.disabled = isBusy || currentStatus.state !== "running";
}

function mountDesktopFrame() {
  setPanels("desktop");
  if (el.desktopFrame.getAttribute("src") === "/desktop/") return;
  el.desktopFrame.src = "/desktop/";
  if (el.apiModal.hidden && !el.catalog.open) el.desktopFrame.focus();
}

function unmountDesktopFrame() {
  streamWatch?.disconnect();
  streamWatch = undefined;
  if (el.desktopFrame.getAttribute("src") === "/desktop/") {
    el.desktopFrame.src = "about:blank";
  }
}

function pauseStudio(disconnected = false) {
  paused = true;
  pollGeneration++;
  owner?.leave();
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = null;
  el.menu.hidePopover();
  if (el.catalog.open) el.catalog.close();
  if (!el.apiModal.hidden) closeApiModal();
  el.topbar.hidden = el.showBarBtn.hidden = true;
  unmountDesktopFrame();
  document.getElementById("paused-title")!.textContent = disconnected
    ? "Studio display disconnected" : "Studio is open elsewhere";
  setPanels("paused");
}

function renderStatus(status: DesktopStatus) {
  if (paused) return;
  currentStatus = status;
  el.statusPill.dataset.state = status.state;

  if (status.omarchyVersion) {
    el.versionBadge.textContent = `Omarchy ${status.omarchyVersion}`;
  }
  if (status.compositor) {
    el.compositorSelect.value = status.compositor;
    el.launchCompositor.value = status.compositor;
  }
  const fallback = status.state === "running" && status.compositor === "hyprland" && status.activeCompositor === "labwc";
  el.fallback.hidden = !fallback;
  el.statusPill.title = fallback ? el.fallback.textContent || "" : "";
  if (status.theme) {
    matchDesktopTheme(status.theme);
    if ([...el.themeSelect.options].some(opt => opt.value === status.theme)) {
      el.themeSelect.value = status.theme;
      el.launchTheme.value = status.theme;
    }
  }

  switch (status.state) {
    case "running": {
      el.statusLabel.textContent = status.activeCompositor === "hyprland" ? "Hyprland"
        : status.activeCompositor === "labwc" ? (fallback ? "Studio · fallback" : "Studio") : "Connecting…";
      el.errorBanner.hidden = true;
      mountDesktopFrame();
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
  themesById = new Map(themes.map(theme => [theme.id, theme]));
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

function signedOut() {
  owner?.leave();
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = null;
  el.menu.hidePopover();
  closeApiModal();
  el.topbar.hidden = true;
  el.showBarBtn.hidden = true;
  unmountDesktopFrame();
  setPanels("auth");
}

async function changeDesktop(action: "start" | "stop" | "restart", compositor?: CompositorChoice, theme?: string) {
  if (busy) return;
  if (action !== "start" && currentStatus.state === "running") {
    const verb = action === "stop" ? "Stop" : "Restart";
    if (!window.confirm(verb + " this desktop? Open applications will close. Save your work first.")) {
      renderStatus(currentStatus);
      return;
    }
  }
  el.menu.hidePopover();
  el.notice.hidden = true;
  setControlsBusy(true);
  if (action !== "stop") {
    unmountDesktopFrame();
    el.statusPill.dataset.state = "starting";
    el.statusLabel.textContent = action === "restart" ? "Restarting…" : "Starting…";
    el.bootMessage.textContent = el.statusLabel.textContent;
    setPanels("boot");
  }
  try {
    const res = await fetchJson<DesktopStatus>("/api/desktop/" + action, {
      method: "POST", body: JSON.stringify({ compositor, theme }),
    });
    if (res.status === 401) return signedOut();
    if (!res.ok || !res.data.state) throw new Error(res.data.error || "Desktop request failed.");
    renderStatus(res.data);
    if (res.data.state === "running" && !res.data.activeCompositor) {
      window.setTimeout(() => void pollStatus(), 1500);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : "Desktop request failed.";
    if (action === "stop") notify(error);
    else renderStatus({state: "error", error});
  } finally {
    setControlsBusy(false);
  }
}

async function switchTheme(theme: string) {
  setControlsBusy(true);
  try {
    const res = await fetchJson<DesktopStatus>("/api/desktop/theme", {
      method: "POST", body: JSON.stringify({ theme }),
    });
    if (res.status === 401) return signedOut();
    if (!res.ok || !res.data.theme) throw new Error(res.data.error || "Theme change failed.");
    renderStatus({ ...currentStatus, ...res.data });
    el.menu.hidePopover();
    el.desktopFrame.focus();
  } catch (err) {
    renderStatus(currentStatus);
    notify(err instanceof Error ? err.message : "Theme change failed.");
  } finally {
    setControlsBusy(false);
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
    notify("Fullscreen is unavailable. Use ▲ to hide the toolbar.");
  }
}

function updateIntegrationSnippets() {
  const origin = window.location.origin;
  const tokenPlaceholder = lastMintedToken ?? "kdk_YOUR_API_TOKEN";
  el.mcpSnippet.textContent = JSON.stringify(
    {
      mcpServers: {
        kerndesk: {
          type: "http",
          url: `${origin}/mcp`,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );
  el.rakazoSnippet.textContent = [
    `KERNDESK_URL=${origin}`,
    `KERNDESK_API_TOKEN=${tokenPlaceholder}`,
  ].join("\n");
}

async function copyWithFeedback(button: HTMLButtonElement, text: string, defaultLabel: string) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied!";
    window.setTimeout(() => {
      button.textContent = defaultLabel;
    }, 1500);
  } catch {
    el.apiError.textContent = "Clipboard unavailable. Select the text and copy it manually.";
    el.apiError.hidden = false;
  }
}

function renderTokenList(list: ApiTokenSummary[]) {
  el.tokenList.innerHTML = "";
  if (list.length === 0) {
    const empty = document.createElement("div");
    empty.className = "token-empty";
    empty.textContent = "No API tokens created yet. Generate one above to connect Rakazo or an MCP client.";
    el.tokenList.appendChild(empty);
    return;
  }

  for (const item of list) {
    const row = document.createElement("div");
    row.className = "token-row";

    const meta = document.createElement("div");
    meta.className = "token-meta";

    const nameEl = document.createElement("strong");
    nameEl.textContent = item.name;
    meta.appendChild(nameEl);

    const scopeEl = document.createElement("span");
    scopeEl.className = "pill pill-accent";
    scopeEl.textContent = item.scope;
    meta.appendChild(scopeEl);

    const prefixEl = document.createElement("span");
    prefixEl.className = "token-prefix";
    prefixEl.textContent = `${item.prefix}…`;
    meta.appendChild(prefixEl);

    const dateEl = document.createElement("span");
    dateEl.className = "token-prefix";
    const createdDate = new Date(item.createdAt).toLocaleDateString();
    dateEl.textContent = item.lastUsedAt
      ? `created ${createdDate} · used ${new Date(item.lastUsedAt).toLocaleDateString()}`
      : `created ${createdDate}`;
    meta.appendChild(dateEl);

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "btn btn-ghost btn-danger";
    revokeBtn.textContent = "Revoke";
    revokeBtn.addEventListener("click", () => {
      if (window.confirm("Revoke access for " + item.name + "?")) void revokeApiToken(item.id).catch(showApiFailure);
    });

    row.appendChild(meta);
    row.appendChild(revokeBtn);
    el.tokenList.appendChild(row);
  }
}

function showApiFailure() {
  el.apiError.textContent = "Request failed. Check your connection and reopen the token list.";
  el.apiError.hidden = false;
}

async function refreshTokens() {
  el.apiError.hidden = true;
  const res = await fetchJson<{ tokens?: ApiTokenSummary[]; error?: string }>("/api/tokens");
  if (!res.ok) {
    el.apiError.textContent = res.data.error || "Failed to load API tokens.";
    el.apiError.hidden = false;
    return;
  }
  renderTokenList(res.data.tokens ?? []);
}

async function createApiToken(event: SubmitEvent) {
  event.preventDefault();
  const name = el.tokenNameInput.value.trim();
  if (!name) return;

  el.apiError.hidden = true;
  el.tokenCreateBtn.disabled = true;
  try {
    const ttlDays = Number.parseInt(el.tokenTtlSelect.value, 10);
    const res = await fetchJson<{ token?: string; summary?: ApiTokenSummary; error?: string }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({
        name,
        scope: el.tokenScopeSelect.value as TokenScope,
        ttlDays: ttlDays > 0 ? ttlDays : null,
      }),
    });
    if (!res.ok || !res.data.token) {
      el.apiError.textContent = res.data.error || "Failed to create API token.";
      el.apiError.hidden = false;
      return;
    }
    if (el.apiModal.hidden) return;
    lastMintedToken = res.data.token;
    el.tokenCreatedValue.textContent = res.data.token;
    el.tokenCreatedBox.hidden = false;
    el.tokenNameInput.value = "";
    updateIntegrationSnippets();
    await refreshTokens();
  } finally {
    el.tokenCreateBtn.disabled = false;
  }
}

async function revokeApiToken(tokenId: string) {
  el.apiError.hidden = true;
  const res = await fetchJson<{ ok?: boolean; error?: string }>(`/api/tokens/${encodeURIComponent(tokenId)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    el.apiError.textContent = res.data.error || "Failed to revoke API token.";
    el.apiError.hidden = false;
    return;
  }
  await refreshTokens();
}

function openApiModal() {
  updateIntegrationSnippets();
  el.menu.hidePopover();
  el.topbar.inert = true;
  el.desktopFrame.inert = true;
  el.apiModal.hidden = false;
  void refreshTokens().catch(showApiFailure);
  el.tokenNameInput.focus();
}

function closeApiModal() {
  if (el.apiModal.hidden) return;
  el.apiModal.hidden = true;
  el.topbar.inert = false;
  el.desktopFrame.inert = false;
  lastMintedToken = null;
  el.tokenCreatedValue.textContent = "";
  el.tokenCreatedBox.hidden = true;
  el.tokenForm.reset();
  updateIntegrationSnippets();
  el.menuButton.focus();
}

function wireEvents() {
  document.getElementById("reconnect-btn")!.onclick = () => {
    if (busy || paused || currentStatus.state !== "running") return;
    el.menu.hidePopover();
    unmountDesktopFrame();
    mountDesktopFrame();
  };
  el.desktopFrame.addEventListener("load", () => {
    streamWatch?.disconnect();
    if (paused || el.desktopFrame.getAttribute("src") !== "/desktop/") return;
    const body = el.desktopFrame.contentDocument?.body;
    if (!body) return;
    // A different browser or a legacy tab can still replace the primary client.
    const check = () => {
      if (body.textContent?.includes("Connection Terminated:") && body.innerText.includes("Connection Terminated:")) {
        pauseStudio(true);
      }
    };
    streamWatch = new MutationObserver(check);
    streamWatch.observe(body, { childList: true, subtree: true, characterData: true });
    check();
  });
  wireCatalog(el.apps, el.catalog, el.desktopFrame);
  el.launchBtn.addEventListener("click", () => {
    void changeDesktop("start",
      el.launchCompositor.value as CompositorChoice,
      el.launchTheme.value,
    );
  });

  el.restartBtn.addEventListener("click", () => {
    void changeDesktop("restart",
      el.compositorSelect.value as CompositorChoice,
      el.themeSelect.value,
    );
  });

  el.stopBtn.addEventListener("click", () => {
    void changeDesktop("stop");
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
      void changeDesktop("restart", next, el.themeSelect.value);
    }
  });

  el.apiBtn.addEventListener("click", () => {
    openApiModal();
  });

  el.apiCloseBtn.addEventListener("click", () => {
    closeApiModal();
  });

  el.apiModal.addEventListener("click", event => {
    if (event.target === el.apiModal) {
      closeApiModal();
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !el.apiModal.hidden) {
      closeApiModal();
    }
  });

  el.tokenForm.addEventListener("submit", event => {
    void createApiToken(event).catch(showApiFailure);
  });

  el.copyTokenBtn.addEventListener("click", () => {
    if (lastMintedToken) {
      void copyWithFeedback(el.copyTokenBtn, lastMintedToken, "Copy Token");
    }
  });

  el.copyMcpBtn.addEventListener("click", () => {
    void copyWithFeedback(el.copyMcpBtn, el.mcpSnippet.textContent || "", "Copy JSON");
  });

  el.copyRakazoBtn.addEventListener("click", () => {
    void copyWithFeedback(el.copyRakazoBtn, el.rakazoSnippet.textContent || "", "Copy Env");
  });

  el.fullscreenBtn.addEventListener("click", () => {
    void toggleFullscreen();
  });

  el.hideBarBtn.addEventListener("click", () => {
    el.topbar.hidden = true;
    el.showBarBtn.hidden = false;
    if (!el.desktopFrame.hidden) el.desktopFrame.focus();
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
  if (paused || busy) return;
  try {
    const generation = ++pollGeneration;
    const res = await fetchJson<DesktopStatus>("/api/desktop/status");
    if (generation !== pollGeneration || busy) return;
    if (res.status === 401) return signedOut();
    if (!res.ok) {
      if (currentStatus.state === "running") el.statusLabel.textContent = "Reconnecting…";
      return;
    }
    const next = res.data;
    if (el.statusLabel.textContent === "Reconnecting…" || next.state !== currentStatus.state || (next.state === "running" && (
      next.activeCompositor !== currentStatus.activeCompositor || next.compositor !== currentStatus.compositor ||
      next.theme !== currentStatus.theme || next.startedAt !== currentStatus.startedAt))) {
      if (next.startedAt !== currentStatus.startedAt) unmountDesktopFrame();
      renderStatus(next);
    }
  } catch {
    if (!busy && currentStatus.state === "running") el.statusLabel.textContent = "Reconnecting…";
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
  const vm = await fetchJson<{ available: boolean }>("/api/vm/status").catch(() => null);
  if (vm?.ok && vm.data.available) {
    document.getElementById("switch-omarchy")!.hidden = false;
    document.getElementById("paused-omarchy")!.hidden = false;
    const key = "kerndesk.desktop." + session.storageId;
    let choice = new URLSearchParams(location.search).get("desktop");
    try { choice ||= localStorage.getItem(key); } catch { /* Offer an explicit choice. */ }
    if (choice === "omarchy") return location.replace("/omarchy.html");
    if (choice !== "studio") {
      const dialog = document.getElementById("choose-desktop") as HTMLDialogElement;
      dialog.showModal();
      await new Promise(resolve => dialog.addEventListener("close", resolve, { once: true }));
    }
    try { localStorage.setItem(key, "studio"); } catch { /* Storage is optional for Studio. */ }
  }
  owner = studioOwner(session.storageId, pauseStudio);
  const resume = async (takeOver: boolean) => {
    const button = document.getElementById("take-over") as HTMLButtonElement;
    button.disabled = true;
    try {
      if (!await owner!.enter(takeOver)) return pauseStudio();
      paused = false;
      setPanels("boot");
      await connectStudio(session, runtimeRes.data, takeOver);
    } catch {
      pauseStudio(true);
    } finally {
      button.disabled = false;
    }
  };
  document.getElementById("take-over")!.onclick = () => void resume(true);
  window.addEventListener("pagehide", () => owner?.leave());
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  await resume(false);
}

async function connectStudio(session: SessionInfo, runtime: RuntimeInfo, takeOver: boolean) {
  el.topbar.hidden = false;
  el.userName.textContent = session.name;
  el.logoutForm.hidden = !session.sso;

  const [themesRes, statusRes] = await Promise.all([
    fetchJson<{ themes: ThemeInfo[] }>("/api/desktop/themes"),
    fetchJson<DesktopStatus>("/api/desktop/status"),
  ]);

  if (paused) return;
  if (!takeOver && statusRes.ok && statusRes.data.state === "running" && statusRes.data.activeDisplays) {
    return pauseStudio();
  }
  const defaultTheme = statusRes.data.theme || runtime?.defaultTheme || "tokyo-night";
  if (themesRes.ok && Array.isArray(themesRes.data.themes) && themesRes.data.themes.length > 0) {
    populateThemes(themesRes.data.themes, defaultTheme);
  } else {
    populateThemes([{ id: "tokyo-night", label: "Tokyo Night" }], "tokyo-night");
  }

  if (statusRes.status === 401) return signedOut();
  if (statusRes.ok) {
    renderStatus(statusRes.data);
    // Auto-start cleanly on visit so opening KernDesk lands straight in Omarchy 4.6 like a web app.
    if (statusRes.data.state === "stopped") {
      await changeDesktop("start",
        statusRes.data.compositor ?? runtime?.compositorDefault ?? "auto",
        defaultTheme,
      );
    }
  } else {
    renderStatus({ state: "error", error: statusRes.data.error || "Desktop service unavailable. Please retry." });
  }

  if (!paused && el.authPanel.hidden) {
    pollTimer = window.setInterval(() => void pollStatus(), 5_000);
  }
}

window.addEventListener("beforeunload", () => {
  if (pollTimer !== null) window.clearInterval(pollTimer);
});

window.addEventListener("focus", () => {
  if (pollTimer !== null) void pollStatus();
});

void init().catch(() => {
  el.bootMessage.textContent = "Could not connect to KernDesk. Reload to retry.";
  setPanels("boot");
});
