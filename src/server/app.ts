import express from "express";
import type { ErrorRequestHandler } from "express";
import { createAuth, type AuthConfig } from "./auth.js";
import { isolationHeaders } from "./headers.js";
import { mirror } from "./mirror.js";

export function createApp({ webRoot, config, localMode }: {
  webRoot: string; config: AuthConfig | null; localMode: boolean;
}) {
  const app = express();
  app.disable("x-powered-by");
  const auth = createAuth(config, localMode);
  const requireSession: express.RequestHandler = async (req, res, next) => {
    if (!await auth.readSession(req)) return res.sendStatus(401);
    return next();
  };

  app.use((_req, res, next) => {
    res.set(isolationHeaders);
    res.set("Referrer-Policy", "same-origin");
    next();
  });
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use(auth.router);
  app.use("/packages/debian", requireSession, mirror);
  app.use("/distros", requireSession, express.static(webRoot + "/distros", {
    fallthrough: false,
    cacheControl: false,
    setHeaders: res => res.setHeader("Cache-Control", "private, max-age=86400"),
  }));
  // Serve the Vite build only. The compiled Node server lives beside it.
  app.use("/assets", express.static(webRoot + "/assets", { fallthrough: false, maxAge: "1y", immutable: true }));
  app.get("/", (_req, res) => res.set("Cache-Control", "no-store").sendFile(webRoot + "/index.html"));

  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    return res.sendStatus(error.status === 404 ? 404 : 500);
  };
  app.use(handleError);
  return app;
}
