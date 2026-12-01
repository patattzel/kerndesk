import express from "express";
import type { ErrorRequestHandler } from "express";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createAuth, type AuthConfig } from "./auth.js";
import { desktopRoutes } from "./desktop-routes.js";
import { legacyImage, managedImage } from "./desktop-runtime.js";
import { attachDesktopWebSockets } from "./desktop-ws.js";
import { isolationHeaders } from "./headers.js";
import { DesktopError, type ManagedDisks } from "./managed-disks.js";
import { mirror } from "./mirror.js";
import type { SafeWispServer } from "./safe-wisp.js";

export function createApp({
  webRoot,
  config,
  localMode,
  disks,
  wisp,
}: {
  webRoot: string;
  config: AuthConfig | null;
  localMode: boolean;
  disks?: ManagedDisks;
  wisp?: SafeWispServer;
}) {
  const app = express();
  app.disable("x-powered-by");
  const auth = createAuth(config, localMode);
  const requireSession: express.RequestHandler = async (req, res, next) => {
    if (!(await auth.readSession(req))) return res.sendStatus(401);
    return next();
  };

  app.use((_req, res, next) => {
    res.set(isolationHeaders);
    res.set("Referrer-Policy", "same-origin");
    next();
  });
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use(auth.router);
  app.get("/api/runtime", requireSession, async (_req, res) => {
    const hasManaged = await access(join(webRoot, "distros", managedImage)).then(() => true, () => false);
    const hasLegacy = !hasManaged && (await access(join(webRoot, "distros", legacyImage)).then(() => true, () => false));
    res.set("Cache-Control", "no-store").json({
      mode: disks?.options.mode ?? "browser",
      storage: disks ? "server" : "local",
      wisp: Boolean(wisp?.started),
      omarchyAvailable: hasManaged || hasLegacy,
    });
  });
  if (disks) app.use("/api/desktop", desktopRoutes(disks, auth.readSession, config?.origin.origin, auth.refreshSession));
  app.use("/packages/debian", requireSession, mirror);
  app.use(
    "/distros",
    requireSession,
    express.static(webRoot + "/distros", {
      fallthrough: false,
      cacheControl: false,
      setHeaders: res => res.setHeader("Cache-Control", "private, max-age=86400"),
    })
  );
  // Serve the Vite build only. The compiled Node server lives beside it.
  app.use("/assets", express.static(webRoot + "/assets", { fallthrough: false, maxAge: "1y", immutable: true }));
  app.get("/", (_req, res) => res.set("Cache-Control", "no-store").sendFile(webRoot + "/index.html"));

  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof DesktopError) return res.status(error.status).json({ error: error.message });
    if ([400, 404, 413, 415].includes(error.status)) return res.sendStatus(error.status);
    console.error(error);
    return res.sendStatus(500);
  };
  app.use(handleError);

  // Automatically attach WebSocket display/input/Wisp handlers on listen() with zero-latency TCP_NODELAY.
  const originalListen = app.listen.bind(app);
  app.listen = ((...args: Parameters<typeof app.listen>) => {
    const server = originalListen(...args);
    server.on("connection", socket => socket.setNoDelay(true));
    const closeWs = attachDesktopWebSockets(server, {
      readSession: auth.readSession,
      origin: config?.origin.origin,
      disks,
      wisp,
    });
    server.once("close", closeWs);
    return server;
  }) as typeof app.listen;

  return app;
}
