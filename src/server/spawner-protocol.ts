import net from "node:net";
import type { CompositorChoice } from "./config.js";

export type SessionState = "stopped" | "starting" | "running" | "error";

export interface ThemeInfo {
  id: string;
  label: string;
  background?: string;
  foreground?: string;
  accent?: string;
}

export interface SessionStatus {
  storageId: string;
  username?: string;
  state: SessionState;
  compositor: CompositorChoice;
  activeCompositor?: "labwc" | "hyprland";
  theme: string;
  socketPath?: string;
  startedAt?: string;
  error?: string;
}

export type SpawnerRequest =
  | {
      op: "start";
      storageId: string;
      displayName: string;
      compositor?: CompositorChoice;
      theme?: string;
    }
  | {
      op: "restart";
      storageId: string;
      displayName: string;
      compositor?: CompositorChoice;
      theme?: string;
    }
  | { op: "stop"; storageId: string }
  | { op: "status"; storageId: string }
  | { op: "setTheme"; storageId: string; theme: string }
  | { op: "themes" }
  | { op: "ping" };

export type SpawnerResponse =
  | { ok: true; status?: SessionStatus; themes?: ThemeInfo[]; pong?: boolean }
  | { ok: false; error: string; code?: number };

export interface DesktopBackend {
  ping(): Promise<boolean>;
  status(storageId: string): Promise<SessionStatus>;
  start(
    storageId: string,
    displayName: string,
    options?: { compositor?: CompositorChoice; theme?: string },
  ): Promise<SessionStatus>;
  restart(
    storageId: string,
    displayName: string,
    options?: { compositor?: CompositorChoice; theme?: string },
  ): Promise<SessionStatus>;
  stop(storageId: string): Promise<SessionStatus>;
  setTheme(storageId: string, theme: string): Promise<SessionStatus>;
  listThemes(): Promise<ThemeInfo[]>;
  getSocketPath(storageId: string): Promise<string | null>;
}

const STORAGE_ID_HASH_RE = /^[a-f0-9]{64}$/;
const THEME_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const VALID_COMPOSITORS = new Set<string>(["auto", "labwc", "hyprland"]);

export function isValidStorageId(value: unknown, allowLocal: boolean): value is string {
  if (typeof value !== "string") return false;
  if (allowLocal && value === "local") return true;
  return STORAGE_ID_HASH_RE.test(value);
}

export function isValidThemeName(value: unknown): value is string {
  return typeof value === "string" && THEME_NAME_RE.test(value);
}

export function isValidCompositor(value: unknown): value is CompositorChoice {
  return typeof value === "string" && VALID_COMPOSITORS.has(value);
}

export class UnixSocketSpawnerClient implements DesktopBackend {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 35_000,
  ) {}

  private request(payload: SpawnerRequest): Promise<SpawnerResponse> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      let buffer = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error("Spawner request timed out."));
        }
      }, this.timeoutMs);

      const finish = (err: Error | null, value?: SpawnerResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        if (err) reject(err);
        else resolve(value!);
      };

      socket.on("connect", () => {
        socket.write(JSON.stringify(payload) + "\n");
      });

      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        const newline = buffer.indexOf("\n");
        if (newline !== -1) {
          const line = buffer.slice(0, newline);
          try {
            finish(null, JSON.parse(line) as SpawnerResponse);
          } catch (err) {
            finish(err instanceof Error ? err : new Error("Invalid spawner response"));
          }
        }
      });

      socket.on("error", err => finish(err));
      socket.on("close", () => {
        if (!settled) finish(new Error("Spawner closed connection without a response."));
      });
    });
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.request({ op: "ping" });
      return res.ok && Boolean(res.pong);
    } catch {
      return false;
    }
  }

  async status(storageId: string): Promise<SessionStatus> {
    const res = await this.request({ op: "status", storageId });
    if (!res.ok || !res.status) throw new Error(res.ok ? "Missing status" : res.error);
    return res.status;
  }

  async start(
    storageId: string,
    displayName: string,
    options?: { compositor?: CompositorChoice; theme?: string },
  ): Promise<SessionStatus> {
    const res = await this.request({
      op: "start",
      storageId,
      displayName,
      compositor: options?.compositor,
      theme: options?.theme,
    });
    if (!res.ok || !res.status) throw new Error(res.ok ? "Missing status" : res.error);
    return res.status;
  }

  async restart(
    storageId: string,
    displayName: string,
    options?: { compositor?: CompositorChoice; theme?: string },
  ): Promise<SessionStatus> {
    const res = await this.request({
      op: "restart",
      storageId,
      displayName,
      compositor: options?.compositor,
      theme: options?.theme,
    });
    if (!res.ok || !res.status) throw new Error(res.ok ? "Missing status" : res.error);
    return res.status;
  }

  async stop(storageId: string): Promise<SessionStatus> {
    const res = await this.request({ op: "stop", storageId });
    if (!res.ok || !res.status) throw new Error(res.ok ? "Missing status" : res.error);
    return res.status;
  }

  async setTheme(storageId: string, theme: string): Promise<SessionStatus> {
    const res = await this.request({ op: "setTheme", storageId, theme });
    if (!res.ok || !res.status) throw new Error(res.ok ? "Missing status" : res.error);
    return res.status;
  }

  async listThemes(): Promise<ThemeInfo[]> {
    const res = await this.request({ op: "themes" });
    if (!res.ok) throw new Error(res.error);
    return res.themes ?? [];
  }

  async getSocketPath(storageId: string): Promise<string | null> {
    const st = await this.status(storageId);
    return st.state === "running" && st.socketPath ? st.socketPath : null;
  }
}
