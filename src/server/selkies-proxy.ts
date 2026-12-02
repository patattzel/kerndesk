import http from "node:http";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { Request, Response } from "express";
import type { Session } from "./auth.js";
import type { DesktopBackend } from "./spawner-protocol.js";

export interface ActivityEntry {
  activeClients: number;
  lastActiveAt: number;
}

export class ActivityTracker {
  private readonly entries = new Map<string, ActivityEntry>();

  touch(storageId: string): void {
    const entry = this.entries.get(storageId);
    if (entry) {
      entry.lastActiveAt = Date.now();
    } else {
      this.entries.set(storageId, { activeClients: 0, lastActiveAt: Date.now() });
    }
  }

  clientConnected(storageId: string): void {
    const entry = this.entries.get(storageId);
    if (entry) {
      entry.activeClients += 1;
      entry.lastActiveAt = Date.now();
    } else {
      this.entries.set(storageId, { activeClients: 1, lastActiveAt: Date.now() });
    }
  }

  clientDisconnected(storageId: string): void {
    const entry = this.entries.get(storageId);
    if (!entry) return;
    entry.activeClients = Math.max(0, entry.activeClients - 1);
    entry.lastActiveAt = Date.now();
  }

  clear(storageId: string): void {
    this.entries.delete(storageId);
  }

  get(storageId: string): ActivityEntry {
    return this.entries.get(storageId) ?? { activeClients: 0, lastActiveAt: 0 };
  }

  idleUsers(idleTimeoutMs: number, now = Date.now()): string[] {
    if (idleTimeoutMs <= 0) return [];
    const result: string[] = [];
    for (const [storageId, entry] of this.entries.entries()) {
      if (entry.activeClients === 0 && now - entry.lastActiveAt >= idleTimeoutMs) {
        result.push(storageId);
      }
    }
    return result;
  }
}

export function isAllowedOrigin(
  req: Pick<IncomingMessage, "headers">,
  expectedOrigin: string | null,
  requireOriginHeader: boolean,
): boolean {
  const origin = req.headers.origin;
  if (expectedOrigin) {
    return origin === expectedOrigin;
  }
  if (!origin) return !requireOriginHeader;
  const host = req.headers.host;
  if (!host) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

export function sanitizeProxyHeaders(
  headers: IncomingMessage["headers"],
  req: Pick<IncomingMessage, "headers" | "socket">,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    // Never forward the user's Cloudron OIDC session cookie to upstream Selkies.
    if (lower === "cookie" || lower === "authorization") continue;
    out[key] = value;
  }
  const host = req.headers.host || "localhost";
  out["x-forwarded-host"] = host;
  out["x-forwarded-proto"] =
    typeof req.headers["x-forwarded-proto"] === "string"
      ? req.headers["x-forwarded-proto"]
      : "https";
  return out;
}

export function proxyHttpToSocket(req: Request, res: Response, socketPath: string): void {
  const upstream = http.request(
    {
      socketPath,
      method: req.method,
      path: req.originalUrl,
      headers: sanitizeProxyHeaders(req.headers, req),
    },
    upstreamRes => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        // Strip upstream frame-ancestors so our own gateway policy governs framing.
        if (key.toLowerCase() === "x-frame-options") continue;
        responseHeaders[key] = value;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstream.on("error", () => {
    if (!res.headersSent) {
      res.status(502).json({ error: "Desktop stream backend is temporarily unavailable." });
    } else {
      res.end();
    }
  });

  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}

function writeHttpError(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${reason.length}\r\n\r\n${reason}`,
  );
  socket.destroy();
}

export function createDesktopUpgradeHandler(options: {
  readSession: (req: Request) => Promise<Session | null>;
  backend: DesktopBackend;
  activity: ActivityTracker;
  expectedOrigin: string | null;
}) {
  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const urlPath = (req.url || "").split("?")[0];
    if (!urlPath.startsWith("/desktop/api")) {
      writeHttpError(socket, 404, "Not Found");
      return;
    }

    if (!isAllowedOrigin(req, options.expectedOrigin, true)) {
      writeHttpError(socket, 403, "Forbidden");
      return;
    }

    const session = await options.readSession(req as unknown as Request);
    if (!session) {
      writeHttpError(socket, 401, "Unauthorized");
      return;
    }

    let socketPath: string | null;
    try {
      socketPath = await options.backend.getSocketPath(session.storageId);
    } catch {
      writeHttpError(socket, 503, "Service Unavailable");
      return;
    }

    if (!socketPath) {
      writeHttpError(socket, 503, "Desktop Session Not Running");
      return;
    }

    const upstream = net.createConnection({ path: socketPath });
    let tracked = false;

    const cleanup = () => {
      if (tracked) {
        tracked = false;
        options.activity.clientDisconnected(session.storageId);
      }
      socket.destroy();
      upstream.destroy();
    };

    upstream.once("connect", () => {
      tracked = true;
      options.activity.clientConnected(session.storageId);

      // Forward the exact HTTP/1.1 upgrade request without Cookie or Authorization headers.
      const lines: string[] = [`${req.method || "GET"} ${req.url || "/desktop/api/websockets"} HTTP/1.1`];
      const rawHeaders = req.rawHeaders;
      for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        const value = rawHeaders[i + 1];
        const lower = key.toLowerCase();
        if (lower === "cookie" || lower === "authorization") continue;
        lines.push(`${key}: ${value}`);
      }
      lines.push("X-Forwarded-Proto: https");
      lines.push("\r\n");

      upstream.write(lines.join("\r\n"));
      if (head.length > 0) upstream.write(head);

      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    upstream.on("error", () => {
      if (!tracked) {
        writeHttpError(socket, 502, "Bad Gateway");
      } else {
        cleanup();
      }
    });

    upstream.on("close", cleanup);
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  };
}
