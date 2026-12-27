import http from "node:http";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import type { AuthContext, Session } from "./auth.js";
import {
  isValidWorkspaceSlug,
  SpawnerError,
  type DesktopBackend,
} from "./spawner-protocol.js";
import { hasTokenScope } from "./tokens.js";

export interface ActivityEntry {
  activeClients: number;
  activeDisplays: number;
  lastActiveAt: number;
}

export class ActivityTracker {
  private readonly entries = new Map<string, ActivityEntry>();

  touch(storageId: string): void {
    const entry = this.entries.get(storageId);
    if (entry) {
      entry.lastActiveAt = Date.now();
    } else {
      this.entries.set(storageId, { activeClients: 0, activeDisplays: 0, lastActiveAt: Date.now() });
    }
  }

  clientConnected(storageId: string, display = false): void {
    this.touch(storageId);
    const entry = this.entries.get(storageId)!;
    entry.activeClients++;
    if (display) entry.activeDisplays++;
  }

  clientDisconnected(storageId: string, display = false): void {
    const entry = this.entries.get(storageId);
    if (!entry) return;
    entry.activeClients = Math.max(0, entry.activeClients - 1);
    if (display) entry.activeDisplays = Math.max(0, entry.activeDisplays - 1);
    entry.lastActiveAt = Date.now();
  }

  clear(storageId: string): void {
    this.entries.delete(storageId);
  }

  get(storageId: string): ActivityEntry {
    return this.entries.get(storageId) ?? { activeClients: 0, activeDisplays: 0, lastActiveAt: 0 };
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
  socket.end(
    `HTTP/1.1 ${statusCode} ${http.STATUS_CODES[statusCode] ?? "Error"}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
  );
}

export function encodePtyInputFrame(payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame.writeUInt8(0, 0);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

export function encodePtyResizeFrame(cols: number, rows: number): Buffer {
  const safeCols = Math.min(1000, Math.max(1, Math.round(cols) || 80));
  const safeRows = Math.min(1000, Math.max(1, Math.round(rows) || 24));
  const frame = Buffer.allocUnsafe(9);
  frame.writeUInt8(1, 0);
  frame.writeUInt32BE(4, 1);
  frame.writeUInt16BE(safeCols, 5);
  frame.writeUInt16BE(safeRows, 7);
  return frame;
}

export function createDesktopUpgradeHandler(options: {
  authenticate?: (req: Pick<IncomingMessage, "headers">) => Promise<AuthContext | null>;
  readSession: (req: Request) => Promise<Session | null>;
  backend: DesktopBackend;
  activity: ActivityTracker;
  expectedOrigin: string | null;
}) {
  const ptyWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
  });

  const resolveAuth = async (req: IncomingMessage): Promise<AuthContext | null> => {
    if (options.authenticate) {
      return options.authenticate(req);
    }
    const session = await options.readSession(req as unknown as Request);
    return session ? { session, authKind: "session" } : null;
  };

  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    socket.on("error", () => {});
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const urlPath = parsedUrl.pathname;

    // 1. Privilege-separated interactive PTY WebSocket (`WS /api/desktop/pty`)
    if (urlPath === "/api/desktop/pty") {
      const authCtx = await resolveAuth(req);
      if (authCtx?.authKind === "token") {
        if (!hasTokenScope(authCtx.tokenScope, "exec")) {
          writeHttpError(socket, 403, "Forbidden");
          return;
        }
      } else {
        if (!isAllowedOrigin(req, options.expectedOrigin, Boolean(options.expectedOrigin))) {
          writeHttpError(socket, 403, "Forbidden");
          return;
        }
        if (!authCtx) {
          writeHttpError(socket, 401, "Unauthorized");
          return;
        }
      }

      if (!options.backend.openPty) {
        writeHttpError(socket, 501, "Not Implemented");
        return;
      }

      const rawWsHeader = req.headers["x-kerndesk-workspace"];
      const wsSlug = Array.isArray(rawWsHeader) ? rawWsHeader[0] : rawWsHeader;
      let workspace: string | undefined;
      if (wsSlug !== undefined && wsSlug.trim() !== "") {
        if (!isValidWorkspaceSlug(wsSlug.trim())) {
          writeHttpError(socket, 400, "Invalid X-Kerndesk-Workspace");
          return;
        }
        workspace = wsSlug.trim();
      }

      const cwd = parsedUrl.searchParams.get("cwd") || undefined;
      const colsParam = Number.parseInt(parsedUrl.searchParams.get("cols") || "120", 10);
      const rowsParam = Number.parseInt(parsedUrl.searchParams.get("rows") || "36", 10);
      const framing = parsedUrl.searchParams.get("framing") === "rakazo" ? "rakazo" : "raw";

      let ptySocketPath: string;
      try {
        const opened = await options.backend.openPty(authCtx.session.storageId, authCtx.session.name, {
          cwd,
          workspace,
          cols: Number.isFinite(colsParam) ? colsParam : 120,
          rows: Number.isFinite(rowsParam) ? rowsParam : 36,
        });
        ptySocketPath = opened.ptySocketPath;
      } catch (err) {
        const status = err instanceof SpawnerError ? err.code : 503;
        writeHttpError(socket, status, "PTY unavailable");
        return;
      }

      const upstream = net.createConnection({ path: ptySocketPath });
      let tracked = false;
      let activeWs: WebSocket | null = null;

      const cleanup = () => {
        if (tracked) {
          tracked = false;
          options.activity.clientDisconnected(authCtx.session.storageId);
        }
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          try {
            activeWs.close();
          } catch {
            // ignore
          }
        }
        upstream.destroy();
        if (!socket.destroyed) socket.destroy();
      };

      upstream.once("connect", () => {
        if (socket.destroyed) {
          upstream.destroy();
          return;
        }
        tracked = true;
        options.activity.clientConnected(authCtx.session.storageId);

        ptyWss.handleUpgrade(req, socket, head, ws => {
          activeWs = ws;

          upstream.on("data", (chunk: Buffer) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk, { binary: true });
            }
          });

          ws.on("message", (rawData, isBinary) => {
            if (upstream.destroyed) return;
            options.activity.touch(authCtx.session.storageId);

            if (framing === "rakazo" && isBinary) {
              const buf = Buffer.isBuffer(rawData)
                ? rawData
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData)
                  : Buffer.from(rawData);
              upstream.write(buf);
              return;
            }

            if (!isBinary) {
              const text = rawData.toString();
              if (text.startsWith("{")) {
                try {
                  const ctrl = JSON.parse(text) as {
                    type?: unknown;
                    cols?: unknown;
                    rows?: unknown;
                    data?: unknown;
                  };
                  if (
                    ctrl.type === "resize" &&
                    typeof ctrl.cols === "number" &&
                    typeof ctrl.rows === "number"
                  ) {
                    upstream.write(encodePtyResizeFrame(ctrl.cols, ctrl.rows));
                    return;
                  }
                  if (ctrl.type === "input" && typeof ctrl.data === "string") {
                    if (ctrl.data.length > 0) {
                      upstream.write(encodePtyInputFrame(Buffer.from(ctrl.data, "utf8")));
                    }
                    return;
                  }
                } catch {
                  // treat non-JSON starting with '{' as literal stdin keystrokes
                }
              }
              if (text.length > 0) {
                upstream.write(encodePtyInputFrame(Buffer.from(text, "utf8")));
              }
              return;
            }

            const buf = Buffer.isBuffer(rawData)
              ? rawData
              : Array.isArray(rawData)
                ? Buffer.concat(rawData)
                : Buffer.from(rawData);
            if (buf.length > 0) {
              upstream.write(encodePtyInputFrame(buf));
            }
          });

          ws.on("close", cleanup);
          ws.on("error", cleanup);
        });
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
      return;
    }

    // 2. Selkies WebCodecs desktop WebSocket proxy (`/desktop/api*`)
    if (!urlPath.startsWith("/desktop/api")) {
      writeHttpError(socket, 404, "Not Found");
      return;
    }

    const authCtx = await resolveAuth(req);
    if (authCtx?.authKind === "token") {
      if (!hasTokenScope(authCtx.tokenScope, "exec")) {
        writeHttpError(socket, 403, "Forbidden");
        return;
      }
    } else {
      if (!isAllowedOrigin(req, options.expectedOrigin, true)) {
        writeHttpError(socket, 403, "Forbidden");
        return;
      }
      if (!authCtx) {
        writeHttpError(socket, 401, "Unauthorized");
        return;
      }
    }

    const session = authCtx.session;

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
        options.activity.clientDisconnected(session.storageId, true);
      }
      socket.destroy();
      upstream.destroy();
    };

    upstream.once("connect", () => {
      tracked = true;
      options.activity.clientConnected(session.storageId, true);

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
  };
}
