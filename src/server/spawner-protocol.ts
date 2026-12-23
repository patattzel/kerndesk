import net from "node:net";
import type { CompositorChoice } from "./config.js";

export type SessionState = "stopped" | "starting" | "running" | "error";

export const MAX_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB binary cap
export const MAX_SPAWNER_FRAME_BYTES = 26 * 1024 * 1024; // 26 MiB JSON/base64 envelope cap
export const MAX_ACTIONS_PER_BATCH = 24;

export class SpawnerError extends Error {
  constructor(
    message: string,
    public readonly code = 500,
  ) {
    super(message);
    this.name = "SpawnerError";
  }
}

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

export interface ExecOptions {
  argv?: string[];
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  autoStart?: boolean;
  workspace?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type ExecStreamEvent =
  | { type: "stdout"; data: string }
  | { type: "stderr"; data: string }
  | { type: "exit"; code: number };

export interface DesktopFileEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size: number;
  mtimeMs: number;
  executable?: boolean;
}

export interface DesktopFileReadResult {
  path: string;
  size: number;
  executable: boolean;
  content: string; // base64
}

export interface DesktopFileWriteResult {
  ok: true;
  path: string;
  bytes: number;
}

export interface ScreenshotResult {
  image: string; // base64 PNG
  mimeType: "image/png";
  width: number;
  height: number;
  activeWindow?: { id: string; title?: string };
}

export type DesktopAction =
  | {
      kind: "pointer";
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      type?: "move" | "down" | "up" | "click" | "double_click";
    }
  | {
      kind: "scroll";
      direction: "up" | "down" | "left" | "right";
      amount?: number;
      x?: number;
      y?: number;
    }
  | {
      kind: "key";
      key: string;
      modifiers?: string[];
    }
  | {
      kind: "type";
      text: string;
    }
  | {
      kind: "clipboard";
      text: string;
      paste?: boolean;
    }
  | {
      kind: "open";
      path: string;
    }
  | {
      kind: "launch";
      application: string;
      uri?: string;
    }
  | {
      kind: "focus";
      application: string;
      uri?: string;
    }
  | {
      kind: "wait";
      ms: number;
    };

export interface ActionsOptions {
  actions: DesktopAction[];
  observe?: boolean;
  settleMs?: number;
  autoStart?: boolean;
  workspace?: string;
}

export interface ActionsResult {
  completed: number;
  observation?: ScreenshotResult;
}

export interface PtyOpenOptions {
  cwd?: string;
  workspace?: string;
  cols?: number;
  rows?: number;
}

export interface PtyOpenResult {
  ptySocketPath: string;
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
  | { op: "ping" }
  | {
      op: "exec";
      storageId: string;
      displayName: string;
      argv?: string[];
      command?: string;
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      autoStart?: boolean;
      workspace?: string;
      stream?: boolean;
    }
  | {
      op: "filesList";
      storageId: string;
      displayName: string;
      path?: string;
      workspace?: string;
    }
  | {
      op: "filesRead";
      storageId: string;
      displayName: string;
      path: string;
      maxBytes?: number;
      workspace?: string;
    }
  | {
      op: "filesWrite";
      storageId: string;
      displayName: string;
      path: string;
      content: string;
      executable?: boolean;
      workspace?: string;
    }
  | {
      op: "screenshot";
      storageId: string;
      displayName: string;
      autoStart?: boolean;
    }
  | {
      op: "actions";
      storageId: string;
      displayName: string;
      actions: DesktopAction[];
      observe?: boolean;
      settleMs?: number;
      autoStart?: boolean;
      workspace?: string;
    }
  | {
      op: "ptyOpen";
      storageId: string;
      displayName: string;
      cwd?: string;
      workspace?: string;
      cols?: number;
      rows?: number;
    };

export type SpawnerStreamChunk = {
  streamEvent: "stdout" | "stderr";
  data: string;
};

export type SpawnerResponse =
  | {
      ok: true;
      status?: SessionStatus;
      themes?: ThemeInfo[];
      pong?: boolean;
      execResult?: ExecResult;
      files?: DesktopFileEntry[];
      fileRead?: DesktopFileReadResult;
      fileWrite?: DesktopFileWriteResult;
      screenshot?: ScreenshotResult;
      actionsResult?: ActionsResult;
      pty?: PtyOpenResult;
    }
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
  exec?(
    storageId: string,
    displayName: string,
    options: ExecOptions,
  ): Promise<ExecResult>;
  execStream?(
    storageId: string,
    displayName: string,
    options: ExecOptions,
    onEvent: (event: ExecStreamEvent) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void>;
  listFiles?(
    storageId: string,
    displayName: string,
    options?: { path?: string; workspace?: string },
  ): Promise<DesktopFileEntry[]>;
  readFile?(
    storageId: string,
    displayName: string,
    filePath: string,
    options?: { maxBytes?: number; workspace?: string },
  ): Promise<DesktopFileReadResult>;
  writeFile?(
    storageId: string,
    displayName: string,
    file: { path: string; content: string; executable?: boolean },
    options?: { workspace?: string },
  ): Promise<DesktopFileWriteResult>;
  screenshot?(
    storageId: string,
    displayName: string,
    options?: { autoStart?: boolean },
  ): Promise<ScreenshotResult>;
  actions?(
    storageId: string,
    displayName: string,
    options: ActionsOptions,
  ): Promise<ActionsResult>;
  openPty?(
    storageId: string,
    displayName: string,
    options?: PtyOpenOptions,
  ): Promise<PtyOpenResult>;
}

const STORAGE_ID_HASH_RE = /^[a-f0-9]{64}$/;
const THEME_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const WORKSPACE_SLUG_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const VALID_COMPOSITORS = new Set<string>(["auto", "labwc", "hyprland"]);
const POINTER_BUTTONS = new Set<string>(["left", "right", "middle"]);
const POINTER_TYPES = new Set<string>(["move", "down", "up", "click", "double_click"]);
const SCROLL_DIRECTIONS = new Set<string>(["up", "down", "left", "right"]);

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

export function isValidWorkspaceSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WORKSPACE_SLUG_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function validateDesktopActions(
  raw: unknown,
  allowEmpty = false,
): { ok: true; actions: DesktopAction[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "actions must be an array." };
  }
  if (!allowEmpty && raw.length === 0) {
    return { ok: false, error: "actions must contain at least 1 action." };
  }
  if (raw.length > MAX_ACTIONS_PER_BATCH) {
    return { ok: false, error: `actions exceeds maximum batch size (${MAX_ACTIONS_PER_BATCH}).` };
  }

  const out: DesktopAction[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") {
      return { ok: false, error: `Action at index ${i} must be an object.` };
    }
    const rec = item as Record<string, unknown>;
    const kind = rec.kind;
    switch (kind) {
      case "pointer": {
        if (typeof rec.x !== "number" || !Number.isFinite(rec.x) || typeof rec.y !== "number" || !Number.isFinite(rec.y)) {
          return { ok: false, error: `pointer action at index ${i} requires finite x and y numbers.` };
        }
        if (rec.button !== undefined && (typeof rec.button !== "string" || !POINTER_BUTTONS.has(rec.button))) {
          return { ok: false, error: `pointer action at index ${i} has invalid button.` };
        }
        if (rec.type !== undefined && (typeof rec.type !== "string" || !POINTER_TYPES.has(rec.type))) {
          return { ok: false, error: `pointer action at index ${i} has invalid type.` };
        }
        out.push({
          kind: "pointer",
          x: rec.x,
          y: rec.y,
          button: rec.button as "left" | "right" | "middle" | undefined,
          type: (rec.type as "move" | "down" | "up" | "click" | "double_click" | undefined) ?? "click",
        });
        break;
      }
      case "scroll": {
        if (typeof rec.direction !== "string" || !SCROLL_DIRECTIONS.has(rec.direction)) {
          return { ok: false, error: `scroll action at index ${i} requires direction (up|down|left|right).` };
        }
        if (rec.amount !== undefined && (typeof rec.amount !== "number" || !Number.isFinite(rec.amount))) {
          return { ok: false, error: `scroll action at index ${i} has invalid amount.` };
        }
        if ((rec.x !== undefined) !== (rec.y !== undefined)) {
          return { ok: false, error: `scroll action at index ${i} requires both x and y when targeting a point.` };
        }
        if (rec.x !== undefined && (typeof rec.x !== "number" || !Number.isFinite(rec.x) || typeof rec.y !== "number" || !Number.isFinite(rec.y))) {
          return { ok: false, error: `scroll action at index ${i} requires finite x and y coordinates.` };
        }
        out.push({
          kind: "scroll",
          direction: rec.direction as "up" | "down" | "left" | "right",
          amount: rec.amount as number | undefined,
          x: rec.x as number | undefined,
          y: rec.y as number | undefined,
        });
        break;
      }
      case "key": {
        if (typeof rec.key !== "string" || !rec.key || rec.key.length > 64 || rec.key.includes("\0")) {
          return { ok: false, error: `key action at index ${i} requires a non-empty key string.` };
        }
        let modifiers: string[] | undefined;
        if (rec.modifiers !== undefined) {
          if (!Array.isArray(rec.modifiers) || rec.modifiers.length > 8 || rec.modifiers.some(m => typeof m !== "string" || !m || m.length > 32)) {
            return { ok: false, error: `key action at index ${i} has invalid modifiers.` };
          }
          modifiers = rec.modifiers as string[];
        }
        out.push({ kind: "key", key: rec.key, modifiers });
        break;
      }
      case "type": {
        if (typeof rec.text !== "string" || rec.text.length > 32_768 || rec.text.includes("\0")) {
          return { ok: false, error: `type action at index ${i} requires a valid text string (<=32 KiB).` };
        }
        out.push({ kind: "type", text: rec.text });
        break;
      }
      case "clipboard": {
        if (typeof rec.text !== "string" || rec.text.length > 65_536 || rec.text.includes("\0")) {
          return { ok: false, error: `clipboard action at index ${i} requires a valid text string (<=64 KiB).` };
        }
        if (rec.paste !== undefined && typeof rec.paste !== "boolean") {
          return { ok: false, error: `clipboard action at index ${i} paste must be boolean.` };
        }
        out.push({ kind: "clipboard", text: rec.text, paste: rec.paste });
        break;
      }
      case "open": {
        if (typeof rec.path !== "string" || !rec.path.trim() || rec.path.length > 4096 || rec.path.includes("\0")) {
          return { ok: false, error: `open action at index ${i} requires a non-empty path or URL.` };
        }
        out.push({ kind: "open", path: rec.path.trim() });
        break;
      }
      case "launch":
      case "focus": {
        if (typeof rec.application !== "string" || !rec.application.trim() || rec.application.length > 128 || rec.application.includes("\0")) {
          return { ok: false, error: `${kind} action at index ${i} requires an application name.` };
        }
        if (rec.uri !== undefined && (typeof rec.uri !== "string" || rec.uri.length > 4096 || rec.uri.includes("\0"))) {
          return { ok: false, error: `${kind} action at index ${i} has invalid uri.` };
        }
        out.push({
          kind,
          application: rec.application.trim(),
          uri: typeof rec.uri === "string" && rec.uri.length > 0 ? rec.uri : undefined,
        });
        break;
      }
      case "wait": {
        if (typeof rec.ms !== "number" || !Number.isFinite(rec.ms) || rec.ms < 0) {
          return { ok: false, error: `wait action at index ${i} requires a non-negative ms number.` };
        }
        out.push({ kind: "wait", ms: Math.min(5000, Math.round(rec.ms)) });
        break;
      }
      default:
        return { ok: false, error: `Unsupported action kind at index ${i}: ${String(kind)}` };
    }
  }
  return { ok: true, actions: out };
}

export class UnixSocketSpawnerClient implements DesktopBackend {
  constructor(
    private readonly socketPath: string,
    private readonly timeoutMs = 35_000,
  ) {}

  private request(payload: SpawnerRequest, customTimeoutMs?: number): Promise<SpawnerResponse> {
    const effectiveTimeout = customTimeoutMs ?? this.timeoutMs;
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new SpawnerError("Spawner request timed out.", 504));
        }
      }, effectiveTimeout);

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

      socket.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_SPAWNER_FRAME_BYTES) {
          socket.destroy();
          finish(new SpawnerError("Spawner response exceeded frame limit.", 413));
          return;
        }
        const nl = chunk.indexOf(0x0a);
        if (nl !== -1) {
          chunks.push(chunk.subarray(0, nl));
          const line = Buffer.concat(chunks).toString("utf8");
          try {
            finish(null, JSON.parse(line) as SpawnerResponse);
          } catch (err) {
            finish(err instanceof Error ? err : new Error("Invalid spawner response"));
          }
        } else {
          chunks.push(chunk);
        }
      });

      socket.on("error", err => finish(err));
      socket.on("close", () => {
        if (!settled) finish(new Error("Spawner closed connection without a response."));
      });
    });
  }

  private unwrap<T>(res: SpawnerResponse, pick: (okRes: Extract<SpawnerResponse, { ok: true }>) => T | undefined, missingMsg: string): T {
    if (!res.ok) {
      throw new SpawnerError(res.error, res.code ?? 500);
    }
    const val = pick(res);
    if (val === undefined) {
      throw new SpawnerError(missingMsg, 500);
    }
    return val;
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
    return this.unwrap(res, r => r.status, "Missing status");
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
    return this.unwrap(res, r => r.status, "Missing status");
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
    return this.unwrap(res, r => r.status, "Missing status");
  }

  async stop(storageId: string): Promise<SessionStatus> {
    const res = await this.request({ op: "stop", storageId });
    return this.unwrap(res, r => r.status, "Missing status");
  }

  async setTheme(storageId: string, theme: string): Promise<SessionStatus> {
    const res = await this.request({ op: "setTheme", storageId, theme });
    return this.unwrap(res, r => r.status, "Missing status");
  }

  async listThemes(): Promise<ThemeInfo[]> {
    const res = await this.request({ op: "themes" });
    if (!res.ok) throw new SpawnerError(res.error, res.code ?? 500);
    return res.themes ?? [];
  }

  async getSocketPath(storageId: string): Promise<string | null> {
    const st = await this.status(storageId);
    return st.state === "running" && st.socketPath ? st.socketPath : null;
  }

  async exec(
    storageId: string,
    displayName: string,
    options: ExecOptions,
  ): Promise<ExecResult> {
    const timeoutBudget = Math.min(300_000, Math.max(5_000, options.timeoutMs ?? 30_000)) + 15_000;
    const res = await this.request(
      {
        op: "exec",
        storageId,
        displayName,
        argv: options.argv,
        command: options.command,
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs,
        autoStart: options.autoStart,
        workspace: options.workspace,
        stream: false,
      },
      timeoutBudget,
    );
    return this.unwrap(res, r => r.execResult, "Missing exec result");
  }

  async execStream(
    storageId: string,
    displayName: string,
    options: ExecOptions,
    onEvent: (event: ExecStreamEvent) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const timeoutBudget = Math.min(300_000, Math.max(5_000, options.timeoutMs ?? 30_000)) + 15_000;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SpawnerError("Command aborted.", 499));
        return;
      }

      const socket = net.createConnection({ path: this.socketPath });
      let remainder = "";
      let settled = false;
      let chain = Promise.resolve();

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new SpawnerError("Streaming exec timed out.", 504));
        }
      }, timeoutBudget);

      const onAbort = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(new SpawnerError("Command aborted.", 499));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket.end();
        if (err) reject(err);
        else resolve();
      };

      socket.on("connect", () => {
        const req: SpawnerRequest = {
          op: "exec",
          storageId,
          displayName,
          argv: options.argv,
          command: options.command,
          cwd: options.cwd,
          env: options.env,
          timeoutMs: options.timeoutMs,
          autoStart: options.autoStart,
          workspace: options.workspace,
          stream: true,
        };
        socket.write(JSON.stringify(req) + "\n");
      });

      socket.on("data", (chunk: Buffer) => {
        remainder += chunk.toString("utf8");
        let nl = remainder.indexOf("\n");
        while (nl !== -1) {
          const line = remainder.slice(0, nl).trim();
          remainder = remainder.slice(nl + 1);
          nl = remainder.indexOf("\n");
          if (!line) continue;
          let parsed: SpawnerResponse | SpawnerStreamChunk;
          try {
            parsed = JSON.parse(line) as SpawnerResponse | SpawnerStreamChunk;
          } catch (err) {
            finish(err instanceof Error ? err : new Error("Invalid stream frame"));
            return;
          }
          if ("streamEvent" in parsed) {
            const ev: ExecStreamEvent = { type: parsed.streamEvent, data: parsed.data };
            chain = chain.then(() => onEvent(ev));
          } else {
            const finalMsg = parsed;
            chain = chain
              .then(async () => {
                if (!finalMsg.ok) {
                  throw new SpawnerError(finalMsg.error, finalMsg.code ?? 500);
                }
                const code = finalMsg.execResult?.code ?? 0;
                await onEvent({ type: "exit", code });
              })
              .then(
                () => finish(null),
                err => finish(err instanceof Error ? err : new Error(String(err))),
              );
            return;
          }
        }
      });

      socket.on("error", err => finish(err));
      socket.on("close", () => {
        if (!settled) {
          chain.then(
            () => finish(new Error("Spawner stream closed before exit frame.")),
            err => finish(err instanceof Error ? err : new Error(String(err))),
          );
        }
      });
    });
  }

  async listFiles(
    storageId: string,
    displayName: string,
    options?: { path?: string; workspace?: string },
  ): Promise<DesktopFileEntry[]> {
    const res = await this.request({
      op: "filesList",
      storageId,
      displayName,
      path: options?.path,
      workspace: options?.workspace,
    });
    return this.unwrap(res, r => r.files, "Missing file list");
  }

  async readFile(
    storageId: string,
    displayName: string,
    filePath: string,
    options?: { maxBytes?: number; workspace?: string },
  ): Promise<DesktopFileReadResult> {
    const res = await this.request(
      {
        op: "filesRead",
        storageId,
        displayName,
        path: filePath,
        maxBytes: options?.maxBytes,
        workspace: options?.workspace,
      },
      60_000,
    );
    return this.unwrap(res, r => r.fileRead, "Missing file content");
  }

  async writeFile(
    storageId: string,
    displayName: string,
    file: { path: string; content: string; executable?: boolean },
    options?: { workspace?: string },
  ): Promise<DesktopFileWriteResult> {
    const res = await this.request(
      {
        op: "filesWrite",
        storageId,
        displayName,
        path: file.path,
        content: file.content,
        executable: file.executable,
        workspace: options?.workspace,
      },
      60_000,
    );
    return this.unwrap(res, r => r.fileWrite, "Missing write result");
  }

  async screenshot(
    storageId: string,
    displayName: string,
    options?: { autoStart?: boolean },
  ): Promise<ScreenshotResult> {
    const res = await this.request(
      {
        op: "screenshot",
        storageId,
        displayName,
        autoStart: options?.autoStart,
      },
      45_000,
    );
    return this.unwrap(res, r => r.screenshot, "Missing screenshot");
  }

  async actions(
    storageId: string,
    displayName: string,
    options: ActionsOptions,
  ): Promise<ActionsResult> {
    const res = await this.request(
      {
        op: "actions",
        storageId,
        displayName,
        actions: options.actions,
        observe: options.observe,
        settleMs: options.settleMs,
        autoStart: options.autoStart,
        workspace: options.workspace,
      },
      120_000,
    );
    return this.unwrap(res, r => r.actionsResult, "Missing actions result");
  }

  async openPty(
    storageId: string,
    displayName: string,
    options?: PtyOpenOptions,
  ): Promise<PtyOpenResult> {
    const res = await this.request({
      op: "ptyOpen",
      storageId,
      displayName,
      cwd: options?.cwd,
      workspace: options?.workspace,
      cols: options?.cols,
      rows: options?.rows,
    });
    return this.unwrap(res, r => r.pty, "Missing PTY socket");
  }
}
