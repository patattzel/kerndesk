import type http from "node:http";
import type { Duplex } from "node:stream";
import type { Request } from "express";
import { WebSocketServer } from "ws";
import type { Session } from "./auth.js";
import type { SafeWispServer } from "./safe-wisp.js";

export interface DesktopWsOptions {
  readSession: (req: Request) => Promise<Session | null>;
  origin?: string;
  wisp?: SafeWispServer;
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

function checkUpgradeOrigin(req: http.IncomingMessage, expectedOrigin?: string): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (expectedOrigin) return origin === expectedOrigin;
  const host = req.headers.host;
  if (!host) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

/**
 * Attaches the authenticated, origin-checked SSRF-safe Wisp WebSocket relay
 * endpoint (`/ws/desktop/wisp`) for browser-mode guests.
 */
export function attachDesktopWebSockets(server: http.Server, opts: DesktopWsOptions): () => void {
  const wispWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  const onUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "";
    const parsed = new URL(rawUrl, "http://localhost");
    const pathname = parsed.pathname;

    if (pathname !== "/ws/desktop/wisp") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (!checkUpgradeOrigin(req, opts.origin)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    void opts
      .readSession(req as unknown as Request)
      .then(session => {
        if (!session) {
          rejectUpgrade(socket, 401, "Unauthorized");
          return;
        }
        if (!opts.wisp) {
          rejectUpgrade(socket, 503, "Service Unavailable");
          return;
        }
        wispWss.handleUpgrade(req, socket, head, ws => {
          opts.wisp!.handleClient(ws);
        });
      })
      .catch(() => rejectUpgrade(socket, 500, "Internal Server Error"));
  };

  server.on("upgrade", onUpgrade);

  return () => {
    server.off("upgrade", onUpgrade);
    for (const client of wispWss.clients) client.terminate();
    wispWss.close();
  };
}
