import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import express from "express";
import type { Request, Response } from "express";
import { cloudronConfig, createAuth, type AuthConfig, type Session } from "./auth.js";
import { loadRuntimeConfig, type CompositorChoice, type RuntimeConfig } from "./config.js";
import { securityHeaders } from "./headers.js";
import {
  ActivityTracker,
  createDesktopUpgradeHandler,
  isAllowedOrigin,
  proxyHttpToSocket,
} from "./selkies-proxy.js";
import {
  isValidCompositor,
  isValidThemeName,
  UnixSocketSpawnerClient,
  type DesktopBackend,
} from "./spawner-protocol.js";

export interface AppOptions {
  authConfig?: AuthConfig | null;
  localMode?: boolean;
  backend?: DesktopBackend;
  runtimeConfig?: RuntimeConfig;
  webDistDir?: string;
  selkiesWebDir?: string;
  idleCheckIntervalMs?: number;
}

export interface CreatedApp {
  app: express.Express;
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
  activity: ActivityTracker;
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

export function createApp(options: AppOptions = {}): CreatedApp {
  const authConfig =
    options.authConfig !== undefined ? options.authConfig : cloudronConfig(process.env);
  const localMode = options.localMode ?? process.env.KERNDESK_LOCAL === "1";
  const runtimeConfig = options.runtimeConfig ?? loadRuntimeConfig(process.env);
  const spawnerSocket = process.env.KERNDESK_SPAWNER_SOCKET || "/run/kerndesk/spawner.sock";
  const backend = options.backend ?? new UnixSocketSpawnerClient(spawnerSocket);
  const webDistDir = options.webDistDir ?? resolve(process.cwd(), "dist/web");
  const selkiesWebDir = resolveSelkiesWebDir(options.selkiesWebDir);
  const expectedOrigin = authConfig?.origin.origin ?? null;

  const auth = createAuth(authConfig, localMode);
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

  async function requireSession(req: Request, res: Response): Promise<Session | null> {
    const session = await auth.readSession(req);
    if (!session) {
      res.status(401).json({ error: "Authentication required." });
      return null;
    }
    await auth.refreshSession(req, res);
    return session;
  }

  function requireSameOrigin(req: Request, res: Response): boolean {
    if (!isAllowedOrigin(req, expectedOrigin, Boolean(authConfig))) {
      res.status(403).json({ error: "Cross-origin request rejected." });
      return false;
    }
    return true;
  }

  const jsonBody = express.json({ limit: "32kb" });

  app.get("/api/desktop/themes", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const session = await requireSession(req, res);
    if (!session) return;
    try {
      const themes = await backend.listThemes();
      res.json({ themes });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : "Failed to list themes." });
    }
  });

  app.get("/api/desktop/status", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const session = await requireSession(req, res);
    if (!session) return;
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
    if (!requireSameOrigin(req, res)) return;
    const session = await requireSession(req, res);
    if (!session) return;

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
    if (!requireSameOrigin(req, res)) return;
    const session = await requireSession(req, res);
    if (!session) return;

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
    if (!requireSameOrigin(req, res)) return;
    const session = await requireSession(req, res);
    if (!session) return;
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
    if (!requireSameOrigin(req, res)) return;
    const session = await requireSession(req, res);
    if (!session) return;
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
    if (req.method !== "GET" && req.method !== "HEAD") {
      if (!requireSameOrigin(req, res)) return;
    }
    const session = await requireSession(req, res);
    if (!session) return;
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
    const session = await auth.readSession(req);
    if (!session) {
      res.redirect(302, "/");
      return;
    }
    await auth.refreshSession(req, res);
    activity.touch(session.storageId);
    selkiesStatic(req, res, next);
  });

  // KernDesk web shell static assets
  if (existsSync(webDistDir)) {
    app.use(
      express.static(webDistDir, {
        index: "index.html",
        maxAge: "1h",
        setHeaders(res, filePath) {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-store");
          }
        },
      }),
    );
  }

  const handleUpgrade = createDesktopUpgradeHandler({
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
    handleUpgrade,
    activity,
    stopReaper: () => {
      if (reaperTimer) {
        clearInterval(reaperTimer);
        reaperTimer = null;
      }
    },
  };
}
