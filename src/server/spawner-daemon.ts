import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadRuntimeConfig, type CompositorChoice } from "./config.js";
import {
  isValidCompositor,
  isValidStorageId,
  isValidThemeName,
  type SessionStatus,
  type SpawnerRequest,
  type SpawnerResponse,
  type ThemeInfo,
} from "./spawner-protocol.js";

const execFileAsync = promisify(execFile);

export interface UserSlotRecord {
  slot: number;
  uid: number;
  gid: number;
  username: string;
  home: string;
  displayName: string;
  compositor: CompositorChoice;
  theme: string;
  createdAt: string;
  lastSeenAt: string;
}

interface UsersRegistry {
  version: 1;
  users: Record<string, UserSlotRecord>;
}

interface ActiveProcess {
  record: UserSlotRecord;
  child: ChildProcess;
  socketPath: string;
  runtimeDir: string;
  compositor: CompositorChoice;
  activeCompositor?: "labwc" | "hyprland";
  theme: string;
  state: "starting" | "running" | "error";
  startedAt: string;
  error?: string;
  logLines: string[];
}

export interface SpawnerDaemonOptions {
  spawnerSocketPath: string;
  usersRegistryPath: string;
  usersRootDir: string;
  socketsRootDir: string;
  runtimeRootDir: string;
  sessionScript: string;
  applyThemeScript: string;
  themesDir: string;
  skelDirs: string[];
  allowLocal: boolean;
  maxUsers: number;
  baseUid: number;
  cloudronGid: number;
  useSetpriv: boolean;
  defaultCompositor: CompositorChoice;
  defaultTheme: string;
  framerate: number;
  videoCrf: number;
  startupTimeoutMs: number;
}

function lookupGroupId(groupName: string, fallback: number): number {
  try {
    const content = readFileSync("/etc/group", "utf8");
    for (const line of content.split("\n")) {
      const parts = line.split(":");
      if (parts[0] === groupName && parts[2]) {
        const parsed = Number.parseInt(parts[2], 10);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  } catch {
    // ignore
  }
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function probeUnixSocket(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    if (!existsSync(socketPath)) {
      resolve(false);
      return;
    }
    const client = net.createConnection({ path: socketPath });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      client.destroy();
      resolve(ok);
    };
    client.setTimeout(300, () => finish(false));
    client.on("connect", () => finish(true));
    client.on("error", () => finish(false));
  });
}

function formatThemeLabel(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function extractColor(content: string, patterns: RegExp[]): string | undefined {
  for (const re of patterns) {
    const match = re.exec(content);
    if (match?.[1]) {
      const raw = match[1].replace(/^0x/i, "").replace(/^#/, "");
      if (/^[0-9a-f]{6}$/i.test(raw)) return `#${raw.toLowerCase()}`;
    }
  }
  return undefined;
}

export function scanOmarchyThemes(themesDir: string): ThemeInfo[] {
  const fallback: ThemeInfo[] = [
    { id: "tokyo-night", label: "Tokyo Night", background: "#1a1b26", foreground: "#c0caf5", accent: "#7aa2f7" },
    { id: "catppuccin", label: "Catppuccin", background: "#1e1e2e", foreground: "#cdd6f4", accent: "#89b4fa" },
    { id: "gruvbox", label: "Gruvbox", background: "#282828", foreground: "#ebdbb2", accent: "#d79921" },
    { id: "nord", label: "Nord", background: "#2e3440", foreground: "#eceff4", accent: "#88c0d0" },
    { id: "rose-pine", label: "Rose Pine", background: "#191724", foreground: "#e0def4", accent: "#ebbcba" },
    { id: "everforest", label: "Everforest", background: "#2d353b", foreground: "#d3c6aa", accent: "#a7c080" },
    { id: "kanagawa", label: "Kanagawa", background: "#1f1f28", foreground: "#dcd7ba", accent: "#7e9cd8" },
  ];

  if (!existsSync(themesDir)) return fallback;

  try {
    const entries = readdirSync(themesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isValidThemeName(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));

    if (entries.length === 0) return fallback;

    return entries.map(id => {
      const dir = join(themesDir, id);
      let background: string | undefined;
      let foreground: string | undefined;
      let accent: string | undefined;

      for (const candidate of ["colors.toml", "alacritty.toml", "waybar.css", "hyprland.conf"]) {
        const file = join(dir, candidate);
        if (!existsSync(file)) continue;
        try {
          const text = readFileSync(file, "utf8");
          background ??= extractColor(text, [
            /background\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /@define-color\s+background\s+(#[0-9a-f]{6})/i,
          ]);
          foreground ??= extractColor(text, [
            /foreground\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /@define-color\s+foreground\s+(#[0-9a-f]{6})/i,
          ]);
          accent ??= extractColor(text, [
            /accent\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /color4\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /blue\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /col\.active_border\s*=\s*rgb\(([0-9a-f]{6})\)/i,
          ]);
        } catch {
          // ignore unreadable theme metadata file
        }
      }

      return {
        id,
        label: formatThemeLabel(id),
        background,
        foreground,
        accent,
      };
    });
  } catch {
    return fallback;
  }
}

export class SessionSpawnerDaemon {
  private readonly sessions = new Map<string, ActiveProcess>();
  private readonly pendingOps = new Map<string, Promise<SessionStatus>>();
  private server: net.Server | null = null;
  private registry: UsersRegistry;

  constructor(private readonly options: SpawnerDaemonOptions) {
    this.registry = this.loadRegistry();
  }

  private loadRegistry(): UsersRegistry {
    try {
      if (existsSync(this.options.usersRegistryPath)) {
        const parsed = JSON.parse(readFileSync(this.options.usersRegistryPath, "utf8")) as UsersRegistry;
        if (parsed && parsed.version === 1 && parsed.users && typeof parsed.users === "object") {
          return parsed;
        }
      }
    } catch {
      // recreate clean registry on corrupt/missing file
    }
    return { version: 1, users: {} };
  }

  private saveRegistry(): void {
    const dir = dirname(this.options.usersRegistryPath);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmp = `${this.options.usersRegistryPath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.registry, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.options.usersRegistryPath);
    try {
      chmodSync(this.options.usersRegistryPath, 0o600);
    } catch {
      // ignore
    }
  }

  private getOrAllocateUser(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): UserSlotRecord {
    const now = new Date().toISOString();
    const existing = this.registry.users[storageId];
    if (existing) {
      existing.displayName = displayName.slice(0, 100) || existing.displayName;
      if (compositor) existing.compositor = compositor;
      if (theme) existing.theme = theme;
      existing.lastSeenAt = now;
      this.saveRegistry();
      return existing;
    }

    const usedSlots = new Set(Object.values(this.registry.users).map(u => u.slot));
    let slot = -1;
    for (let i = 0; i < this.options.maxUsers; i++) {
      if (!usedSlots.has(i)) {
        slot = i;
        break;
      }
    }
    if (slot === -1) {
      throw new Error(`Maximum desktop user capacity (${this.options.maxUsers}) reached.`);
    }

    const username = `omabox${String(slot).padStart(3, "0")}`;
    const uid = this.options.baseUid + slot;
    const gid = this.options.baseUid + slot;
    const record: UserSlotRecord = {
      slot,
      uid,
      gid,
      username,
      home: join(this.options.usersRootDir, username),
      displayName: displayName.slice(0, 100) || username,
      compositor: compositor ?? this.options.defaultCompositor,
      theme: theme ?? this.options.defaultTheme,
      createdAt: now,
      lastSeenAt: now,
    };
    this.registry.users[storageId] = record;
    this.saveRegistry();
    return record;
  }

  private async ensureUserDirectories(record: UserSlotRecord): Promise<{ socketDir: string; runtimeDir: string }> {
    mkdirSync(this.options.usersRootDir, { recursive: true, mode: 0o711 });
    mkdirSync(this.options.socketsRootDir, { recursive: true, mode: 0o751 });
    mkdirSync(this.options.runtimeRootDir, { recursive: true, mode: 0o711 });

    const home = record.home;
    const firstInitMarker = join(home, ".kerndesk-initialized");
    const isNew = !existsSync(firstInitMarker);

    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (isNew) {
      for (const skelDir of this.options.skelDirs) {
        if (!existsSync(skelDir)) continue;
        try {
          cpSync(skelDir, home, { recursive: true, force: true, preserveTimestamps: true });
        } catch {
          // continue if optional skel dir has unreadable entry
        }
      }
      for (const subdir of ["Desktop", "Documents", "Downloads", "Pictures", "Projects", ".config", ".local/share", ".cache"]) {
        mkdirSync(join(home, subdir), { recursive: true, mode: 0o700 });
      }
      writeFileSync(firstInitMarker, `initialized=${new Date().toISOString()}\n`, { mode: 0o600 });
    }

    const socketDir = join(this.options.socketsRootDir, record.username);
    const runtimeDir = join(this.options.runtimeRootDir, record.username);
    const runtimeTmp = join(runtimeDir, "tmp");

    mkdirSync(socketDir, { recursive: true, mode: 0o2750 });
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(runtimeTmp, { recursive: true, mode: 0o700 });

    if (this.options.useSetpriv) {
      // Recursively own newly initialized home, and always enforce strict directory ownership + modes.
      if (isNew) {
        await execFileAsync("chown", ["-R", `${record.uid}:${record.gid}`, home]);
      } else {
        chownSync(home, record.uid, record.gid);
      }
      chmodSync(home, 0o700);

      chownSync(runtimeDir, record.uid, record.gid);
      chmodSync(runtimeDir, 0o700);
      chownSync(runtimeTmp, record.uid, record.gid);
      chmodSync(runtimeTmp, 0o700);

      // Setgid cloudron on socketDir so Selkies' Unix socket inherits group `cloudron`
      // and is readable/connectable ONLY by this user and the `cloudron` gateway!
      chownSync(socketDir, record.uid, this.options.cloudronGid);
      chmodSync(socketDir, 0o2750);
    }

    return { socketDir, runtimeDir };
  }

  private buildStatus(storageId: string): SessionStatus {
    const active = this.sessions.get(storageId);
    const record = active?.record ?? this.registry.users[storageId];
    if (!active) {
      return {
        storageId,
        username: record?.username,
        state: "stopped",
        compositor: record?.compositor ?? this.options.defaultCompositor,
        theme: record?.theme ?? this.options.defaultTheme,
      };
    }

    // Read active compositor marker written by kerndesk-user-session.sh if present.
    let activeCompositor = active.activeCompositor;
    const compFile = join(active.runtimeDir, "active-compositor");
    try {
      if (existsSync(compFile)) {
        const val = readFileSync(compFile, "utf8").trim();
        if (val === "labwc" || val === "hyprland") {
          activeCompositor = val;
          active.activeCompositor = val;
        }
      }
    } catch {
      // ignore
    }

    return {
      storageId,
      username: active.record.username,
      state: active.state,
      compositor: active.compositor,
      activeCompositor,
      theme: active.theme,
      socketPath: active.state === "running" ? active.socketPath : undefined,
      startedAt: active.startedAt,
      error: active.error,
    };
  }

  private runSerialized(storageId: string, fn: () => Promise<SessionStatus>): Promise<SessionStatus> {
    const prev = this.pendingOps.get(storageId) ?? Promise.resolve(this.buildStatus(storageId));
    const next = prev.catch(() => this.buildStatus(storageId)).then(fn);
    this.pendingOps.set(storageId, next);
    next.finally(() => {
      if (this.pendingOps.get(storageId) === next) {
        this.pendingOps.delete(storageId);
      }
    });
    return next;
  }

  async startSession(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const existing = this.sessions.get(storageId);
      if (existing && existing.state === "running" && existing.child.exitCode === null) {
        if (await probeUnixSocket(existing.socketPath)) {
          return this.buildStatus(storageId);
        }
        await this.terminateProcess(existing);
        this.sessions.delete(storageId);
      }

      const record = this.getOrAllocateUser(storageId, displayName, compositor, theme);
      const { socketDir, runtimeDir } = await this.ensureUserDirectories(record);
      const socketPath = join(socketDir, "selkies.sock");
      try {
        rmSync(socketPath, { force: true });
      } catch {
        // ignore
      }

      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/share/omarchy/bin:/lsiopy/bin:/usr/local/bin:/usr/bin:/bin",
        HOME: record.home,
        USER: record.username,
        LOGNAME: record.username,
        SHELL: "/usr/bin/bash",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        XDG_RUNTIME_DIR: runtimeDir,
        TMPDIR: join(runtimeDir, "tmp"),
        XDG_CONFIG_HOME: join(record.home, ".config"),
        XDG_DATA_HOME: join(record.home, ".local/share"),
        XDG_CACHE_HOME: join(record.home, ".cache"),
        KERNDESK_USER_DISPLAY_NAME: record.displayName,
        KERNDESK_COMPOSITOR: record.compositor,
        KERNDESK_THEME: record.theme,
        KERNDESK_FRAMERATE: String(this.options.framerate),
        KERNDESK_VIDEO_CRF: String(this.options.videoCrf),
        SELKIES_UNIX_SOCKET: socketPath,
        SELKIES_SUBFOLDER: "/desktop/",
      };

      const cmd = this.options.useSetpriv ? "setpriv" : this.options.sessionScript;
      const args = this.options.useSetpriv
        ? [
            `--reuid=${record.uid}`,
            `--regid=${record.gid}`,
            "--clear-groups",
            "--no-new-privs",
            "--",
            this.options.sessionScript,
          ]
        : [];

      const child = spawn(cmd, args, {
        cwd: record.home,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const active: ActiveProcess = {
        record,
        child,
        socketPath,
        runtimeDir,
        compositor: record.compositor,
        theme: record.theme,
        state: "starting",
        startedAt: new Date().toISOString(),
        logLines: [],
      };
      this.sessions.set(storageId, active);

      const recordLog = (chunk: Buffer, isErr: boolean) => {
        const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          active.logLines.push(line);
          if (active.logLines.length > 40) active.logLines.shift();
          if (isErr) console.error(`[kerndesk-session:${record.username}] ${line}`);
        }
      };
      child.stdout?.on("data", chunk => recordLog(chunk, false));
      child.stderr?.on("data", chunk => recordLog(chunk, true));

      child.on("exit", (code, signal) => {
        if (this.sessions.get(storageId) === active) {
          if (active.state === "running" || active.state === "starting") {
            active.state = "error";
            active.error = `Desktop session exited (${signal ?? `code ${code}`}).`;
            console.error(`[kerndesk-spawner] ${record.username} exited (${signal ?? `code ${code}`})`);
          }
          try {
            rmSync(socketPath, { force: true });
          } catch {
            // ignore
          }
        }
      });

      const deadline = Date.now() + this.options.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.killed) {
          active.state = "error";
          const tail = active.logLines.slice(-6).join(" | ");
          active.error = tail || `Desktop session exited prematurely (${child.exitCode}).`;
          console.error(`[kerndesk-spawner] ${record.username} failed to start: ${active.error}`);
          return this.buildStatus(storageId);
        }
        if (await probeUnixSocket(socketPath)) {
          active.state = "running";
          active.error = undefined;
          return this.buildStatus(storageId);
        }
        await sleep(150);
      }

      await this.terminateProcess(active);
      active.state = "error";
      active.error = active.logLines.slice(-6).join(" | ") || "Timed out waiting for Selkies Wayland session.";
      console.error(`[kerndesk-spawner] ${record.username} timed out: ${active.error}`);
      return this.buildStatus(storageId);
    });
  }

  private async terminateProcess(active: ActiveProcess): Promise<void> {
    const pid = active.child.pid;
    if (pid && active.child.exitCode === null) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          active.child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline && active.child.exitCode === null) {
        await sleep(100);
      }
      if (active.child.exitCode === null) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            active.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
    try {
      rmSync(active.socketPath, { force: true });
    } catch {
      // ignore
    }
  }

  async stopSession(storageId: string): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const active = this.sessions.get(storageId);
      if (active) {
        await this.terminateProcess(active);
        this.sessions.delete(storageId);
      }
      return this.buildStatus(storageId);
    });
  }

  async restartSession(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): Promise<SessionStatus> {
    await this.stopSession(storageId);
    return this.startSession(storageId, displayName, compositor, theme);
  }

  async applyTheme(storageId: string, theme: string): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const record = this.registry.users[storageId];
      if (record) {
        record.theme = theme;
        this.saveRegistry();
      }
      const active = this.sessions.get(storageId);
      if (active) {
        active.theme = theme;
        if (active.state === "running" && existsSync(this.options.applyThemeScript)) {
          const env: NodeJS.ProcessEnv = {
            PATH: "/usr/share/omarchy/bin:/usr/local/bin:/usr/bin:/bin",
            HOME: active.record.home,
            USER: active.record.username,
            XDG_RUNTIME_DIR: active.runtimeDir,
            XDG_CONFIG_HOME: join(active.record.home, ".config"),
            XDG_DATA_HOME: join(active.record.home, ".local/share"),
            WAYLAND_DISPLAY: "wayland-0",
          };
          try {
            if (this.options.useSetpriv) {
              await execFileAsync(
                "setpriv",
                [
                  `--reuid=${active.record.uid}`,
                  `--regid=${active.record.gid}`,
                  "--clear-groups",
                  "--no-new-privs",
                  "--",
                  this.options.applyThemeScript,
                  theme,
                ],
                { env, timeout: 15_000 },
              );
            } else {
              await execFileAsync(this.options.applyThemeScript, [theme], { env, timeout: 15_000 });
            }
          } catch (err) {
            console.error(`[spawner] Theme switch to ${theme} reported warning:`, err);
          }
        }
      }
      return this.buildStatus(storageId);
    });
  }

  private async handleRequest(req: SpawnerRequest): Promise<SpawnerResponse> {
    switch (req.op) {
      case "ping":
        return { ok: true, pong: true };
      case "themes":
        return { ok: true, themes: scanOmarchyThemes(this.options.themesDir) };
      case "status":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return { ok: true, status: this.buildStatus(req.storageId) };
      case "start":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (req.compositor !== undefined && !isValidCompositor(req.compositor)) {
          return { ok: false, error: "Invalid compositor", code: 400 };
        }
        if (req.theme !== undefined && !isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return {
          ok: true,
          status: await this.startSession(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.compositor,
            req.theme,
          ),
        };
      case "restart":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (req.compositor !== undefined && !isValidCompositor(req.compositor)) {
          return { ok: false, error: "Invalid compositor", code: 400 };
        }
        if (req.theme !== undefined && !isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return {
          ok: true,
          status: await this.restartSession(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.compositor,
            req.theme,
          ),
        };
      case "stop":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return { ok: true, status: await this.stopSession(req.storageId) };
      case "setTheme":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (!isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return { ok: true, status: await this.applyTheme(req.storageId, req.theme) };
      default:
        return { ok: false, error: "Unknown operation", code: 400 };
    }
  }

  async listen(): Promise<void> {
    const dir = dirname(this.options.spawnerSocketPath);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    rmSync(this.options.spawnerSocketPath, { force: true });

    const server = net.createServer(socket => {
      let buffer = "";
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (buffer.length > 65_536) {
          socket.end(JSON.stringify({ ok: false, error: "Request too large", code: 413 }) + "\n");
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        const raw = buffer.slice(0, newline);
        buffer = "";
        let parsed: SpawnerRequest;
        try {
          parsed = JSON.parse(raw) as SpawnerRequest;
        } catch {
          socket.end(JSON.stringify({ ok: false, error: "Invalid JSON", code: 400 }) + "\n");
          return;
        }
        void this.handleRequest(parsed)
          .then(res => socket.end(JSON.stringify(res) + "\n"))
          .catch(err => {
            const msg = err instanceof Error ? err.message : "Spawner internal error";
            socket.end(JSON.stringify({ ok: false, error: msg, code: 500 }) + "\n");
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.spawnerSocketPath, () => resolve());
    });

    if (this.options.useSetpriv) {
      chownSync(this.options.spawnerSocketPath, 0, this.options.cloudronGid);
      chmodSync(this.options.spawnerSocketPath, 0o660);
    } else {
      chmodSync(this.options.spawnerSocketPath, 0o600);
    }
    this.server = server;
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
    }
    await Promise.all([...this.sessions.keys()].map(id => this.stopSession(id)));
    rmSync(this.options.spawnerSocketPath, { force: true });
  }
}

export function createDefaultSpawnerOptions(env: NodeJS.ProcessEnv = process.env): SpawnerDaemonOptions {
  const cfg = loadRuntimeConfig(env);
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const dataDir = env.KERNDESK_DATA_DIR || "/app/data";
  const runDir = env.KERNDESK_RUN_DIR || "/run/kerndesk";
  return {
    spawnerSocketPath: env.KERNDESK_SPAWNER_SOCKET || join(runDir, "spawner.sock"),
    usersRegistryPath: join(dataDir, "users.json"),
    usersRootDir: join(dataDir, "users"),
    socketsRootDir: join(runDir, "sockets"),
    runtimeRootDir: join(runDir, "runtime"),
    sessionScript: env.KERNDESK_SESSION_SCRIPT || "/usr/local/bin/kerndesk-user-session.sh",
    applyThemeScript: env.KERNDESK_APPLY_THEME_SCRIPT || "/usr/local/bin/kerndesk-apply-theme.sh",
    themesDir: env.KERNDESK_THEMES_DIR || "/usr/share/omarchy/themes",
    skelDirs: ["/etc/skel", "/usr/share/kerndesk/skel"],
    allowLocal: env.KERNDESK_LOCAL === "1",
    maxUsers: cfg.maxUsers,
    baseUid: Number.parseInt(env.KERNDESK_BASE_UID || "2000", 10) || 2000,
    cloudronGid: lookupGroupId("cloudron", 999),
    useSetpriv: isRoot && env.KERNDESK_DISABLE_SETPRIV !== "1",
    defaultCompositor: cfg.compositorDefault,
    defaultTheme: cfg.defaultTheme,
    framerate: cfg.framerate,
    videoCrf: cfg.videoCrf,
    startupTimeoutMs: Number.parseInt(env.KERNDESK_STARTUP_TIMEOUT_MS || "25000", 10) || 25_000,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const options = createDefaultSpawnerOptions();
  const daemon = new SessionSpawnerDaemon(options);
  await daemon.listen();
  console.log(`[kerndesk-spawner] Listening on ${options.spawnerSocketPath} (setpriv=${options.useSetpriv})`);

  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
