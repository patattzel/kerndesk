import { ManagedDisks } from "./managed-disks.js";
import { desktopRoutes } from "./desktop-routes.js";
import { SafeWispServer } from "./safe-wisp.js";
import { fileURLToPath } from "node:url";
import { isAction, isAppId } from "./catalog-data.js";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import express from "express";
import type { Request, Response } from "express";
import {
  cloudronConfig,
  createAuth,
  type AuthConfig,
  type AuthContext,
} from "./auth.js";
import { loadRuntimeConfig, type CompositorChoice, type RuntimeConfig } from "./config.js";
import { securityHeaders } from "./headers.js";
import { createMcpPostHandler, setMcpCorsHeaders } from "./mcp.js";
import {
  ActivityTracker,
  createDesktopUpgradeHandler,
  isAllowedOrigin,
  proxyHttpToSocket,
} from "./selkies-proxy.js";
import {
  isValidCompositor,
  isValidThemeName,
  isValidWorkspaceSlug,
  SpawnerError,
  UnixSocketSpawnerClient,
  validateDesktopActions,
  type DesktopBackend,
  type ExecStreamEvent,
} from "./spawner-protocol.js";
import {
  ApiTokenStore,
  hasTokenScope,
  isValidTokenScope,
  type TokenScope,
} from "./tokens.js";

export interface AppOptions {
  authConfig?: AuthConfig | null;
  localMode?: boolean;
  backend?: DesktopBackend;
  runtimeConfig?: RuntimeConfig;
  webDistDir?: string;
  selkiesWebDir?: string;
  dataDir?: string;
  guestImage?: string;
  tokens?: ApiTokenStore;
  idleCheckIntervalMs?: number;
}

export interface CreatedApp {
  app: express.Express;
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
  activity: ActivityTracker;
  tokens: ApiTokenStore;
  stopReaper: () => void;
}

function resolveSelkiesWebDir(explicit?: string): string {
  if (explicit) return explicit;
  for (const candidate of [
    process.env.SELKIES_WEB_ROOT,
    "/usr/share/selkies/selkies-dashboard",
    "/usr/share/selkies/web",
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "/usr/share/selkies/selkies-dashboard";
}

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(process.cwd(), "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // ignore
  }
  return "0.3.1";
}

function sendBackendError(res: Response, err: unknown, fallbackMessage: string, defaultStatus = 503): void {
  if (err instanceof SpawnerError) {
    res.status(err.code).json({ error: err.message });
    return;
  }
  res.status(defaultStatus).json({
    error: err instanceof Error ? err.message : fallbackMessage,
  });
}

export function createApp(options: AppOptions = {}): CreatedApp {
  const authConfig =
    options.authConfig !== undefined ? options.authConfig : cloudronConfig(process.env);
  const localMode = options.localMode ?? process.env.KERNDESK_LOCAL === "1";
  const runtimeConfig = options.runtimeConfig ?? loadRuntimeConfig(process.env);
  const spawnerSocket = process.env.KERNDESK_SPAWNER_SOCKET || "/run/kerndesk/spawner.sock";
  const backend = options.backend ?? new UnixSocketSpawnerClient(spawnerSocket);
  const webDistDir = options.webDistDir ?? resolve(process.cwd(), "dist/web");
  const selkiesWebDir = resolveSelkiesWebDir(options.selkiesWebDir);
  const dataDir =
    options.dataDir ??
    process.env.KERNDESK_DATA_DIR ??
    (existsSync("/app/data") ? "/app/data" : resolve(process.cwd(), ".local-data"));
  const tokens = options.tokens ?? new ApiTokenStore(dataDir);
  const expectedOrigin = authConfig?.origin.origin ?? null;
  const appVersion = readPackageVersion();

  const auth = createAuth(authConfig, localMode, tokens);
  const activity = new ActivityTracker();

  const app = express();
  app.disable("x-powered-by");

  app.use((_req, res, next) => {
    for (const [key, value] of Object.entries(securityHeaders)) {
      res.setHeader(key, value);
    }
    next();
  });

  app.get("/health", async (_req, res) => {
    const spawnerOk = await backend.ping();
    res.set("Cache-Control", "no-store").json({
      ok: true,
      engine: "selkies-native",
      spawner: spawnerOk,
      omarchyVersion: runtimeConfig.omarchyVersion,
    });
  });

  app.use(auth.router);

  const disks = new ManagedDisks({
    root: resolve(dataDir, "browser"),
    image: resolve(options.guestImage ?? process.env.KERNDESK_GUEST_IMAGE ?? "/usr/share/kerndesk/omarchy-4.6.3.erofs"),
  });
  const wisp = new SafeWispServer();
  async function interactiveSession(req: IncomingMessage) {
    const ctx = await auth.authenticate(req);
    return ctx?.authKind === "session" ? ctx.session : null;
  }
  app.use("/api/vm", desktopRoutes(disks, interactiveSession, expectedOrigin ?? undefined, auth.refreshSession));

  app.get("/api/runtime", (_req, res) => {
    res.set("Cache-Control", "no-store").json({
      engine: "selkies-native",
      omarchyVersion: runtimeConfig.omarchyVersion,
      omarchyChannel: runtimeConfig.omarchyChannel,
      compositorDefault: runtimeConfig.compositorDefault,
      defaultTheme: runtimeConfig.defaultTheme,
      idleTimeoutMinutes: runtimeConfig.idleTimeoutMinutes,
      maxUsers: runtimeConfig.maxUsers,
      sso: Boolean(authConfig),
    });
  });

  function requireSameOrigin(req: Request, res: Response): boolean {
    if (!isAllowedOrigin(req, expectedOrigin, Boolean(authConfig))) {
      res.status(403).json({ error: "Cross-origin request rejected." });
      return false;
    }
    return true;
  }

  async function requireAccess(
    req: Request,
    res: Response,
    requiredScope: TokenScope | "session",
  ): Promise<AuthContext | null> {
    const isMutating = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const hasAuthHeader =
      typeof req.headers.authorization === "string" && req.headers.authorization.trim() !== "";

    // For browser-cookie mutating requests, preserve CSRF Origin rejection prior to session check.
    if (isMutating && !hasAuthHeader) {
      if (!requireSameOrigin(req, res)) return null;
    }

    const ctx = await auth.authenticate(req);
    if (!ctx) {
      res.status(401).json({ error: "Authentication required." });
      return null;
    }

    if (ctx.authKind === "session") {
      await auth.refreshSession(req, res);
      return ctx;
    }

    if (requiredScope === "session") {
      res.status(403).json({ error: "This endpoint requires an interactive browser session." });
      return null;
    }

    if (!hasTokenScope(ctx.tokenScope, requiredScope)) {
      res.status(403).json({
        error: `Insufficient API token scope: '${ctx.tokenScope ?? "none"}' cannot perform '${requiredScope}' operations.`,
      });
      return null;
    }

    return ctx;
  }

  function readWorkspaceHeader(
    req: Request,
    res: Response,
  ): { ok: true; workspace?: string } | { ok: false } {
    const raw = req.headers["x-kerndesk-workspace"];
    if (raw === undefined) return { ok: true };
    const value = (Array.isArray(raw) ? raw[0] : raw).trim();
    if (!value) return { ok: true };
    if (!isValidWorkspaceSlug(value)) {
      res.status(400).json({
        error: "Invalid X-Kerndesk-Workspace header (must match ^[a-zA-Z0-9._-]{1,64}$ and not be '.' or '..').",
      });
      return { ok: false };
    }
    return { ok: true, workspace: value };
  }

  const jsonBody = express.json({ limit: "32kb" });
  const automationBody = express.json({ limit: "256kb" });
  const fileWriteBody = express.json({ limit: "25mb" });

  // Scoped API Token management (strictly interactive browser session only; tokens cannot mint tokens)
  app.get("/api/tokens", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "session");
    if (!ctx) return;
    res.json({ tokens: tokens.listForUser(ctx.session.storageId) });
  });

  app.post("/api/tokens", jsonBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "session");
    if (!ctx) return;

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      res.status(400).json({ error: "Token name is required." });
      return;
    }
    const scopeRaw = body.scope === undefined ? "full" : body.scope;
    if (!isValidTokenScope(scopeRaw)) {
      res.status(400).json({ error: "Invalid token scope (must be 'read', 'exec', or 'full')." });
      return;
    }
    let ttlDays: number | null = null;
    if (body.ttlDays !== undefined && body.ttlDays !== null) {
      if (typeof body.ttlDays !== "number" || !Number.isFinite(body.ttlDays) || body.ttlDays < 0) {
        res.status(400).json({ error: "ttlDays must be a non-negative number or null." });
        return;
      }
      ttlDays = body.ttlDays > 0 ? body.ttlDays : null;
    }

    try {
      const created = await tokens.createToken(
        { storageId: ctx.session.storageId, displayName: ctx.session.name },
        { name, scope: scopeRaw, ttlDays },
      );
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create API token." });
    }
  });

  app.delete("/api/tokens/:id", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "session");
    if (!ctx) return;
    const tokenId = String(req.params.id || "");
    const revoked = await tokens.revokeToken(ctx.session.storageId, tokenId);
    if (!revoked) {
      res.status(404).json({ error: "API token not found." });
      return;
    }
    res.json({ ok: true });
  });

  // Streamable HTTP Model Context Protocol (MCP 2025-03-26) endpoint
  const mcpPostHandler = createMcpPostHandler({
    backend,
    activity,
    runtimeConfig,
    appVersion,
  });

  app.options("/mcp", (_req, res) => {
    setMcpCorsHeaders(res);
    res.status(204).end();
  });

  app.get("/mcp", (_req, res) => {
    setMcpCorsHeaders(res);
    res.setHeader("Allow", "POST, DELETE, OPTIONS");
    res.status(405).json({ error: "Method Not Allowed: server-push SSE is not enabled; use POST /mcp." });
  });

  app.delete("/mcp", async (req, res) => {
    setMcpCorsHeaders(res);
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;
    res.status(204).end();
  });

  app.post("/mcp", fileWriteBody, async (req, res) => {
    setMcpCorsHeaders(res);
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;
    await mcpPostHandler(req, res, ctx);
  });

  async function handleApps(req: Request, res: Response) {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "session");
    if (!ctx) return;
    let args = ["list"];
    if (req.method === "POST") {
      if (!requireSameOrigin(req, res)) return;
      const { action, id } = req.body ?? {};
      if (!isAction(action) || !isAppId(id)) {
        res.status(400).json({ error: "Unknown app or action." });
        return;
      }
      args = [action, id];
    }
    const { storageId, name } = ctx.session;
    try {
      if (!backend.exec) {
        res.status(501).json({ error: "The catalog requires a native desktop." });
        return;
      }
      if ((await backend.status(storageId)).state !== "running") {
        res.status(409).json({ error: "Start your desktop to manage apps." });
        return;
      }
      activity.touch(storageId);
      const result = await backend.exec(storageId, name, {
        argv: [process.execPath, fileURLToPath(new URL("./catalog.js", import.meta.url)), ...args],
        timeoutMs: 8000,
      });
      if (result.code !== 0) {
        res.status(409).json({ error: args[0] === "open" ? "Could not open this app. Refresh and try again." : "Could not access your launcher. Check your profile and refresh." });
        return;
      }
      res.json({ states: JSON.parse(result.stdout) });
    } catch {
      res.status(503).json({ error: "App catalog unavailable. Try again." });
    }
  }
  app.get("/api/desktop/apps", handleApps);
  app.post("/api/desktop/apps", jsonBody, handleApps);

  app.get("/api/desktop/themes", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;
    try {
      const themes = await backend.listThemes();
      res.json({ themes });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : "Failed to list themes." });
    }
  });

  app.get("/api/desktop/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;
    const { session } = ctx;
    try {
      const status = await backend.status(session.storageId);
      const act = activity.get(session.storageId);
      res.json({
        state: status.state,
        username: status.username,
        compositor: status.compositor,
        activeCompositor: status.activeCompositor,
        theme: status.theme,
        startedAt: status.startedAt,
        activeClients: act.activeClients,
        activeDisplays: act.activeDisplays,
        lastActiveAt: act.lastActiveAt ? new Date(act.lastActiveAt).toISOString() : undefined,
        error: status.error,
        omarchyVersion: runtimeConfig.omarchyVersion,
      });
    } catch (err) {
      res.status(503).json({
        state: "error",
        error: err instanceof Error ? err.message : "Spawner unavailable.",
      });
    }
  });

  app.post("/api/desktop/start", jsonBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const { session } = ctx;

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    let compositor: CompositorChoice | undefined;
    if (body.compositor !== undefined) {
      if (!isValidCompositor(body.compositor)) {
        res.status(400).json({ error: "Invalid compositor choice." });
        return;
      }
      compositor = body.compositor;
    }
    let theme: string | undefined;
    if (body.theme !== undefined) {
      if (!isValidThemeName(body.theme)) {
        res.status(400).json({ error: "Invalid theme name." });
        return;
      }
      theme = body.theme;
    }

    try {
      activity.touch(session.storageId);
      const status = await backend.start(session.storageId, session.name, { compositor, theme });
      const act = activity.get(session.storageId);
      res.status(status.state === "running" ? 200 : 503).json({
        state: status.state,
        username: status.username,
        compositor: status.compositor,
        activeCompositor: status.activeCompositor,
        theme: status.theme,
        startedAt: status.startedAt,
        activeClients: act.activeClients,
        error: status.error,
        omarchyVersion: runtimeConfig.omarchyVersion,
      });
    } catch (err) {
      res.status(503).json({
        state: "error",
        error: err instanceof Error ? err.message : "Failed to start desktop session.",
      });
    }
  });

  app.post("/api/desktop/restart", jsonBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const { session } = ctx;

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    let compositor: CompositorChoice | undefined;
    if (body.compositor !== undefined) {
      if (!isValidCompositor(body.compositor)) {
        res.status(400).json({ error: "Invalid compositor choice." });
        return;
      }
      compositor = body.compositor;
    }
    let theme: string | undefined;
    if (body.theme !== undefined) {
      if (!isValidThemeName(body.theme)) {
        res.status(400).json({ error: "Invalid theme name." });
        return;
      }
      theme = body.theme;
    }

    try {
      activity.touch(session.storageId);
      const status = await backend.restart(session.storageId, session.name, { compositor, theme });
      const act = activity.get(session.storageId);
      res.status(status.state === "running" ? 200 : 503).json({
        state: status.state,
        username: status.username,
        compositor: status.compositor,
        activeCompositor: status.activeCompositor,
        theme: status.theme,
        startedAt: status.startedAt,
        activeClients: act.activeClients,
        error: status.error,
        omarchyVersion: runtimeConfig.omarchyVersion,
      });
    } catch (err) {
      res.status(503).json({
        state: "error",
        error: err instanceof Error ? err.message : "Failed to restart desktop session.",
      });
    }
  });

  app.post("/api/desktop/stop", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const { session } = ctx;
    try {
      const status = await backend.stop(session.storageId);
      activity.clear(session.storageId);
      res.json({
        state: status.state,
        username: status.username,
        compositor: status.compositor,
        theme: status.theme,
      });
    } catch (err) {
      res.status(503).json({
        state: "error",
        error: err instanceof Error ? err.message : "Failed to stop desktop session.",
      });
    }
  });

  app.post("/api/desktop/theme", jsonBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const { session } = ctx;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (!isValidThemeName(body.theme)) {
      res.status(400).json({ error: "Invalid theme name." });
      return;
    }
    try {
      activity.touch(session.storageId);
      const status = await backend.setTheme(session.storageId, body.theme);
      res.json({
        state: status.state,
        compositor: status.compositor,
        activeCompositor: status.activeCompositor,
        theme: status.theme,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : "Failed to apply theme.",
      });
    }
  });

  // Privilege-separated command execution (`POST /api/desktop/exec`) — JSON or streaming NDJSON
  app.post("/api/desktop/exec", automationBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const ws = readWorkspaceHeader(req, res);
    if (!ws.ok) return;

    if (!backend.exec) {
      res.status(501).json({ error: "Command execution backend is not available." });
      return;
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    let argv: string[] | undefined;
    if (body.argv !== undefined) {
      if (!Array.isArray(body.argv) || body.argv.length === 0 || body.argv.some(item => typeof item !== "string")) {
        res.status(400).json({ error: "argv must be a non-empty array of strings." });
        return;
      }
      argv = body.argv as string[];
    }
    const command = typeof body.command === "string" ? body.command : undefined;
    if (!argv && (!command || !command.trim())) {
      res.status(400).json({ error: "Either command or non-empty argv is required." });
      return;
    }
    if (body.cwd !== undefined && typeof body.cwd !== "string") {
      res.status(400).json({ error: "cwd must be a string." });
      return;
    }
    let env: Record<string, string> | undefined;
    if (body.env !== undefined) {
      if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) {
        res.status(400).json({ error: "env must be a string key-value object." });
        return;
      }
      const outEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
        if (typeof v !== "string") {
          res.status(400).json({ error: `env.${k} must be a string.` });
          return;
        }
        outEnv[k] = v;
      }
      env = outEnv;
    }
    let timeoutMs: number | undefined;
    if (body.timeoutMs !== undefined) {
      if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
        res.status(400).json({ error: "timeoutMs must be a positive number." });
        return;
      }
      timeoutMs = body.timeoutMs;
    }

    const execOpts = {
      argv,
      command,
      cwd: body.cwd as string | undefined,
      env,
      timeoutMs,
      autoStart: body.autoStart === true,
      workspace: ws.workspace,
    };

    const { session } = ctx;
    activity.touch(session.storageId);

    const accept = String(req.headers.accept || "").toLowerCase();
    const wantStream = body.stream === true || accept.includes("application/x-ndjson");

    if (wantStream) {
      res.status(200);
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const abort = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abort.abort();
      };
      req.on("close", onClose);

      const keepAlive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write("\n");
        }
      }, 15_000);
      keepAlive.unref();

      const writeEvent = (ev: ExecStreamEvent) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(JSON.stringify(ev) + "\n");
        }
      };

      try {
        if (backend.execStream) {
          await backend.execStream(session.storageId, session.name, execOpts, writeEvent, abort.signal);
        } else {
          const result = await backend.exec(session.storageId, session.name, execOpts);
          if (result.stdout) writeEvent({ type: "stdout", data: result.stdout });
          if (result.stderr) writeEvent({ type: "stderr", data: result.stderr });
          writeEvent({ type: "exit", code: result.code });
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          writeEvent({
            type: "stderr",
            data: `${err instanceof Error ? err.message : "Command execution failed."}\n`,
          });
          writeEvent({ type: "exit", code: 1 });
        }
      } finally {
        clearInterval(keepAlive);
        req.off("close", onClose);
        if (!res.writableEnded) res.end();
      }
      return;
    }

    try {
      const result = await backend.exec(session.storageId, session.name, execOpts);
      res.json(result);
    } catch (err) {
      sendBackendError(res, err, "Command execution failed.");
    }
  });

  // Confined user/workspace file listing & reading (`GET /api/desktop/files`)
  app.get("/api/desktop/files", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;
    const ws = readWorkspaceHeader(req, res);
    if (!ws.ok) return;

    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    const mode = typeof req.query.mode === "string" ? req.query.mode : "list";
    const { session } = ctx;
    activity.touch(session.storageId);

    if (mode === "read") {
      if (!backend.readFile) {
        res.status(501).json({ error: "File read backend is not available." });
        return;
      }
      if (!relPath.trim()) {
        res.status(400).json({ error: "path query parameter is required when mode=read." });
        return;
      }
      let maxBytes: number | undefined;
      if (req.query.maxBytes !== undefined) {
        const parsed = Number(req.query.maxBytes);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          res.status(400).json({ error: "Invalid maxBytes query parameter." });
          return;
        }
        maxBytes = parsed;
      }
      try {
        const file = await backend.readFile(session.storageId, session.name, relPath, {
          maxBytes,
          workspace: ws.workspace,
        });
        res.json(file);
      } catch (err) {
        sendBackendError(res, err, "Failed to read file.");
      }
      return;
    }

    if (mode !== "list") {
      res.status(400).json({ error: "Invalid mode query parameter (must be 'list' or 'read')." });
      return;
    }

    if (!backend.listFiles) {
      res.status(501).json({ error: "File list backend is not available." });
      return;
    }

    try {
      const files = await backend.listFiles(session.storageId, session.name, {
        path: relPath,
        workspace: ws.workspace,
      });
      res.json({ path: relPath, files });
    } catch (err) {
      sendBackendError(res, err, "Failed to list directory.");
    }
  });

  // Confined user/workspace atomic binary file write (`POST /api/desktop/files`)
  app.post("/api/desktop/files", fileWriteBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const ws = readWorkspaceHeader(req, res);
    if (!ws.ok) return;

    if (!backend.writeFile) {
      res.status(501).json({ error: "File write backend is not available." });
      return;
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const filePath = typeof body.path === "string" ? body.path : "";
    if (!filePath.trim()) {
      res.status(400).json({ error: "path is required." });
      return;
    }
    if (typeof body.content !== "string") {
      res.status(400).json({ error: "content must be a base64-encoded string." });
      return;
    }
    if (body.executable !== undefined && typeof body.executable !== "boolean") {
      res.status(400).json({ error: "executable must be a boolean." });
      return;
    }

    const { session } = ctx;
    activity.touch(session.storageId);

    try {
      const written = await backend.writeFile(
        session.storageId,
        session.name,
        {
          path: filePath,
          content: body.content,
          executable: body.executable === true,
        },
        { workspace: ws.workspace },
      );
      res.json(written);
    } catch (err) {
      sendBackendError(res, err, "Failed to write file.");
    }
  });

  // Wayland PNG screenshot capture (`POST /api/desktop/screenshot`)
  app.post("/api/desktop/screenshot", jsonBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "read");
    if (!ctx) return;

    if (!backend.screenshot) {
      res.status(501).json({ error: "Screenshot backend is not available." });
      return;
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
      res.status(400).json({ error: "autoStart must be a boolean." });
      return;
    }

    const { session } = ctx;
    activity.touch(session.storageId);

    try {
      const shot = await backend.screenshot(session.storageId, session.name, {
        autoStart: body.autoStart !== false,
      });
      res.json(shot);
    } catch (err) {
      sendBackendError(res, err, "Failed to capture desktop screenshot.");
    }
  });

  // Batch Wayland GUI actions (`POST /api/desktop/actions`)
  app.post("/api/desktop/actions", automationBody, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const ctx = await requireAccess(req, res, "exec");
    if (!ctx) return;
    const ws = readWorkspaceHeader(req, res);
    if (!ws.ok) return;

    if (!backend.actions) {
      res.status(501).json({ error: "GUI actions backend is not available." });
      return;
    }

    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    const observe = body.observe === true;
    const validated = validateDesktopActions(body.actions, observe);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }
    if (body.settleMs !== undefined && (typeof body.settleMs !== "number" || !Number.isFinite(body.settleMs) || body.settleMs < 0)) {
      res.status(400).json({ error: "settleMs must be a non-negative number." });
      return;
    }
    if (body.autoStart !== undefined && typeof body.autoStart !== "boolean") {
      res.status(400).json({ error: "autoStart must be a boolean." });
      return;
    }

    const { session } = ctx;
    activity.touch(session.storageId);

    try {
      const result = await backend.actions(session.storageId, session.name, {
        actions: validated.actions,
        observe,
        settleMs: body.settleMs !== undefined ? Math.min(5000, Math.round(body.settleMs)) : undefined,
        autoStart: body.autoStart !== false,
        workspace: ws.workspace,
      });
      res.json(result);
    } catch (err) {
      sendBackendError(res, err, "Failed to execute desktop actions.");
    }
  });

  // Redirect bare /desktop (no trailing slash) to /desktop/ so Selkies relative ./api URLs resolve properly.
  app.use((req, res, next) => {
    if (req.path === "/desktop" && (req.method === "GET" || req.method === "HEAD")) {
      res.redirect(302, "/desktop/");
      return;
    }
    next();
  });

  // Authenticated reverse proxy for Selkies HTTP API (/desktop/api and /desktop/api/*)
  app.use("/desktop/api", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const neededScope: TokenScope = req.method === "GET" || req.method === "HEAD" ? "read" : "exec";
    const ctx = await requireAccess(req, res, neededScope);
    if (!ctx) return;
    const { session } = ctx;
    activity.touch(session.storageId);
    let socketPath: string | null;
    try {
      socketPath = await backend.getSocketPath(session.storageId);
    } catch {
      res.status(503).json({ error: "Desktop spawner is unavailable." });
      return;
    }
    if (!socketPath) {
      res.status(503).json({ error: "Desktop session is not running." });
      return;
    }
    proxyHttpToSocket(req, res, socketPath);
  });

  // Authenticated Selkies web client static assets at /desktop/*
  const selkiesStatic = express.static(selkiesWebDir, {
    index: "index.html",
    maxAge: "1h",
    setHeaders(res, filePath) {
      if (filePath.endsWith(".html") || filePath.endsWith("manifest.json")) {
        res.setHeader("Cache-Control", "no-store");
      }
    },
  });

  app.use("/desktop", async (req, res, next) => {
    const ctx = await auth.authenticate(req);
    if (!ctx) {
      res.redirect(302, "/");
      return;
    }
    if (ctx.authKind === "session") {
      await auth.refreshSession(req, res);
    }
    activity.touch(ctx.session.storageId);
    selkiesStatic(req, res, next);
  });

  // KernDesk web shell static assets
  if (existsSync(webDistDir)) {
    app.use(
      express.static(webDistDir, {
        index: "index.html",
        maxAge: "1h",
        setHeaders(res, filePath) {
          if (filePath.endsWith("omarchy.html") || /\.m?js$/.test(filePath)) {
            res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
          }
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-store");
          }
        },
      }),
    );
  }

  const nativeUpgrade = createDesktopUpgradeHandler({
    authenticate: auth.authenticate,
    readSession: auth.readSession,
    backend,
    activity,
    expectedOrigin,
  });

  const idleTimeoutMs = runtimeConfig.idleTimeoutMinutes * 60_000;
  let reaperTimer: NodeJS.Timeout | null = null;
  if (idleTimeoutMs > 0) {
    const intervalMs = options.idleCheckIntervalMs ?? 60_000;
    reaperTimer = setInterval(() => {
      for (const storageId of activity.idleUsers(idleTimeoutMs)) {
        activity.clear(storageId);
        void backend.stop(storageId).catch(() => {});
      }
    }, intervalMs);
    reaperTimer.unref();
  }

  return {
    app,
    async handleUpgrade(req, socket, head) {
      if (!req.url?.startsWith("/api/vm/")) return nativeUpgrade(req, socket, head);
      const url = new URL(req.url, "http://localhost");
      const token = url.searchParams.get("lease") ?? "";
      const session = await interactiveSession(req);
      if (url.pathname !== "/api/vm/wisp" || !isAllowedOrigin(req, expectedOrigin, true) ||
          !session || !disks.owns(session.storageId, token)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      wisp.upgrade(req, socket, head, session.storageId, () => disks.owns(session.storageId, token));
    },
    activity,
    tokens,
    stopReaper: () => {
      wisp.close();
      void disks.close();
      if (reaperTimer) {
        clearInterval(reaperTimer);
        reaperTimer = null;
      }
    },
  };
}
