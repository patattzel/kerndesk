// WebSocket display/input/control & Wisp bridge, adapted in part from Kernbox (patattzel/kernbox @ 5f04c14, MIT).
import type { IncomingMessage, Server } from "node:http";
import type { Request } from "express";
import { promisify } from "node:util";
import { deflateRaw } from "node:zlib";
import { WebSocketServer, type WebSocket } from "ws";
import type { Session } from "./auth.js";
import { isValidAppAction, isValidKeyboardLayout } from "./desktop-runtime.js";
import type { ManagedDisks } from "./managed-disks.js";
import type { SafeWispServer } from "./safe-wisp.js";

const deflateRawAsync = promisify(deflateRaw);
const VALID_BUTTONS = new Set([272, 273, 274, 275, 276]);

function originAllowed(req: IncomingMessage, configuredOrigin?: string): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (configuredOrigin) return origin === configuredOrigin;
  const host = req.headers.host;
  if (!host) return false;
  return origin === `https://${host}` || origin === `http://${host}`;
}

export interface DesktopWebSocketOptions {
  readSession: (req: Request) => Promise<Session | null>;
  origin?: string;
  disks?: ManagedDisks;
  wisp?: SafeWispServer;
}

export function attachDesktopWebSockets(server: Server, opts: DesktopWebSocketOptions) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      try {
        const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        const isWisp = url.pathname === "/ws/desktop/wisp";
        const isDisplay = url.pathname === "/ws/desktop/display";
        if (!isWisp && !isDisplay) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!originAllowed(req, opts.origin)) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        const session = await opts.readSession(req as unknown as Request);
        if (!session) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }

        if (isWisp) {
          if (!opts.wisp?.started) {
            socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, ws => {
            opts.wisp!.handleClient(ws);
          });
          return;
        }

        const token = url.searchParams.get("token") ?? undefined;
        if (!opts.disks || !token || !opts.disks.peekHosted(session.storageId, token)) {
          socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
          socket.destroy();
          return;
        }

        wss.handleUpgrade(req, socket, head, ws => {
          handleHostedDisplayWs(ws, opts.disks!, session.storageId, token);
        });
      } catch {
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
      }
    })();
  });

  return () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}

function handleHostedDisplayWs(ws: WebSocket, disks: ManagedDisks, owner: string, token: string) {
  let lastSeq = -1;
  let lastW = 0;
  let lastH = 0;
  let lastRaw: Buffer | null = null;
  let wasReady = false;
  let pumping = false;
  let closed = false;
  let unchangedCount = 0;
  let lastKeyAt = 0;
  let frameTimer: NodeJS.Timeout | null = null;

  const sendJson = (payload: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  };

  const sendIdle = () => {
    if (ws.readyState === ws.OPEN) ws.send(Buffer.from([0x02, 0, 0, 0, 0]), { binary: true });
  };

  sendIdle();

  const scheduleFrame = (delayMs: number) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = setTimeout(tickFrame, delayMs);
  };

  const tickFrame = () => {
    frameTimer = null;
    if (closed || ws.readyState !== ws.OPEN) return;
    if (pumping || ws.bufferedAmount > 2 * 1024 * 1024) {
      scheduleFrame(150);
      return;
    }
    const hosted = disks.peekHosted(owner, token);
    if (!hosted) {
      sendJson({ type: "error", message: "The desktop session expired or belongs to another device." });
      ws.close(4009, "Lease expired");
      return;
    }
    if (hosted.error) {
      sendJson({ type: "error", message: hosted.error });
      ws.close(4011, "Hosted desktop error");
      return;
    }
    const vm = hosted.vm;
    if (!hosted.ready || !vm) {
      scheduleFrame(350);
      return;
    }

    // Briefly yield during rapid keystrokes on software llvmpipe, then refresh immediately.
    const now = Date.now();
    if (wasReady && now - lastKeyAt < 220) {
      scheduleFrame(120);
      return;
    }

    const seq = vm.frameSeq;
    if (wasReady && seq === lastSeq) {
      unchangedCount = Math.min(unchangedCount + 1, 8);
      vm.requestFrame();
      scheduleFrame(Math.min(450, 140 + unchangedCount * 60));
      return;
    }

    const frame = hosted.frame();
    if (!frame) {
      if (wasReady) {
        wasReady = false;
        lastSeq = -1;
        lastRaw = null;
        sendIdle();
      }
      scheduleFrame(300);
      return;
    }
    if (!wasReady) {
      wasReady = true;
      sendJson({ type: "ready", bootMs: hosted.bootMs, width: frame.width, height: frame.height });
    }
    lastSeq = seq;
    const rawBytes = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
    if (lastRaw && frame.width === lastW && frame.height === lastH && Buffer.compare(rawBytes, lastRaw) === 0) {
      unchangedCount = Math.min(unchangedCount + 1, 8);
      scheduleFrame(Math.min(550, 180 + unchangedCount * 80));
      return;
    }

    unchangedCount = 0;
    pumping = true;
    const copy = Buffer.from(rawBytes);
    void deflateRawAsync(copy, { level: 1 })
      .then(compressed => {
        if (closed || ws.readyState !== ws.OPEN) return;
        lastRaw = copy;
        lastW = frame.width;
        lastH = frame.height;
        const pkt = Buffer.allocUnsafe(5 + compressed.byteLength);
        pkt[0] = 0x01;
        pkt.writeUInt16LE(frame.width, 1);
        pkt.writeUInt16LE(frame.height, 3);
        compressed.copy(pkt, 5);
        ws.send(pkt, { binary: true });
      })
      .catch(() => {})
      .finally(() => {
        pumping = false;
        scheduleFrame(140);
      });
  };

  scheduleFrame(200);

  const statsTimer = setInterval(() => {
    const hosted = disks.peekHosted(owner, token);
    if (!hosted?.ready) return;
    const stats = hosted.stats();
    if (stats) sendJson({ type: "stats", stats });
  }, 5000);

  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    const hosted = disks.peekHosted(owner, token);
    if (!hosted) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    const ev = hosted.vm?.evdev;
    const type = msg.type;

    if (type === "ping") {
      sendJson({ type: "pong" });
      return;
    }
    if (type === "key" && ev && hosted.ready) {
      const code = msg.code;
      const down = msg.down;
      if (typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 255 && typeof down === "boolean") {
        lastKeyAt = Date.now();
        unchangedCount = 0;
        ev.key(code, down);
      }
      return;
    }
    if (type === "move" && ev && hosted.ready) {
      const x = msg.x;
      const y = msg.y;
      if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
        unchangedCount = 0;
        ev.moveTo(Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y)));
      }
      return;
    }
    if (type === "button" && ev && hosted.ready) {
      const code = msg.code;
      const down = msg.down;
      if (typeof code === "number" && VALID_BUTTONS.has(code) && typeof down === "boolean") {
        unchangedCount = 0;
        ev.tabletButton(code, down);
      }
      return;
    }
    if (type === "wheel" && ev && hosted.ready) {
      const clicks = msg.clicks;
      if (typeof clicks === "number" && Number.isFinite(clicks)) {
        ev.tabletWheel(Math.max(-10, Math.min(10, Math.round(clicks))));
      }
      return;
    }
    if (type === "releaseAll" && ev) {
      ev.releaseAll();
      return;
    }
    if (type === "resize" && hosted.ready) {
      const width = msg.width;
      const height = msg.height;
      if (typeof width === "number" && typeof height === "number") {
        const applied = hosted.resizeDisplay(width, height);
        if (applied) {
          lastSeq = -1;
          lastRaw = null;
          sendJson({ type: "resized", ...applied });
        }
      }
      return;
    }
    if (type === "setLayout" && isValidKeyboardLayout(msg.layout) && hosted.ready) {
      const layout = msg.layout;
      void hosted
        .setKeyboardLayout(layout)
        .then(ok => sendJson({ type: "layoutResult", ok, layout }))
        .catch(() => sendJson({ type: "layoutResult", ok: false, layout }));
      return;
    }
    if (type === "clipboardSet" && typeof msg.text === "string" && hosted.ready) {
      const text = msg.text.slice(0, 256 * 1024);
      const paste = msg.paste === true;
      void hosted
        .setClipboard(text, paste)
        .then(ok => sendJson({ type: "clipboardSetResult", ok, length: text.length }))
        .catch(() => sendJson({ type: "clipboardSetResult", ok: false }));
      return;
    }
    if (type === "clipboardGet" && hosted.ready) {
      void hosted
        .getClipboard()
        .then(text => sendJson({ type: "clipboardData", ok: true, text }))
        .catch(() => sendJson({ type: "clipboardData", ok: false, text: "" }));
      return;
    }
    if (type === "launchApp" && isValidAppAction(msg.app) && hosted.ready) {
      const app = msg.app;
      void hosted
        .launchApp(app)
        .then(ok => sendJson({ type: "launchResult", ok, app }))
        .catch(() => sendJson({ type: "launchResult", ok: false, app }));
      return;
    }
    if (type === "listThemes" && hosted.ready) {
      void hosted
        .listThemes()
        .then(result => sendJson({ type: "themes", ...result }))
        .catch(() => sendJson({ type: "themes", current: "tokyo-night", themes: ["tokyo-night"] }));
      return;
    }
    if (type === "setTheme" && typeof msg.theme === "string" && hosted.ready) {
      const theme = msg.theme;
      void hosted
        .setTheme(theme)
        .then(ok => {
          lastSeq = -1;
          lastRaw = null;
          sendJson({ type: "themeResult", ok, theme });
        })
        .catch(() => sendJson({ type: "themeResult", ok: false, theme }));
    }
  });

  ws.on("close", () => {
    closed = true;
    if (frameTimer) clearTimeout(frameTimer);
    clearInterval(statsTimer);
    disks.peekHosted(owner, token)?.vm?.evdev?.releaseAll();
  });
}
