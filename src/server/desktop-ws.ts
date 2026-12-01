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

export const TILE_SIZE = 64;
const MAX_CONTROL_QUEUE = 6;

export function hashTileU32(
  pixels: Uint32Array,
  stride: number,
  x0: number,
  y0: number,
  tw: number,
  th: number
): number {
  let h = 0x811c9dc5;
  for (let y = y0; y < y0 + th; y++) {
    let idx = y * stride + x0;
    const end = idx + tw;
    for (; idx < end; idx++) {
      h ^= pixels[idx];
      h = Math.imul(h, 0x01000193);
    }
  }
  return h >>> 0;
}

export function packDirtyTiles(
  rgba: Buffer,
  width: number,
  tiles: Array<{ x: number; y: number; w: number; h: number }>
): Buffer {
  let totalBytes = 0;
  for (const t of tiles) totalBytes += 8 + t.w * t.h * 4;
  const out = Buffer.allocUnsafe(totalBytes);
  let pos = 0;
  const rowStride = width * 4;
  for (const t of tiles) {
    out.writeUInt16LE(t.x, pos);
    out.writeUInt16LE(t.y, pos + 2);
    out.writeUInt16LE(t.w, pos + 4);
    out.writeUInt16LE(t.h, pos + 6);
    pos += 8;
    const tileRowBytes = t.w * 4;
    for (let row = 0; row < t.h; row++) {
      const srcStart = (t.y + row) * rowStride + t.x * 4;
      rgba.copy(out, pos, srcStart, srcStart + tileRowBytes);
      pos += tileRowBytes;
    }
  }
  return out;
}

function handleHostedDisplayWs(ws: WebSocket, disks: ManagedDisks, owner: string, token: string) {
  let lastSeq = -1;
  let lastW = 0;
  let lastH = 0;
  let prevHashes: Uint32Array | null = null;
  let wasReady = false;
  let pumping = false;
  let closed = false;
  let unchangedCount = 0;
  let lastKeyAt = 0;
  let pendingPull = true;
  let frameTimer: NodeJS.Timeout | null = null;

  // Serialize guest control commands (setTheme, launchApp, clipboard, etc.) with a bounded queue
  // so rapid clicks cannot spawn unbounded parallel shells inside the VM.
  const controlQueue: Array<() => Promise<void>> = [];
  let runningControl = false;
  const enqueueControl = (task: () => Promise<void>) => {
    if (closed || controlQueue.length >= MAX_CONTROL_QUEUE) return false;
    controlQueue.push(task);
    if (!runningControl) {
      runningControl = true;
      void (async () => {
        try {
          while (!closed && controlQueue.length > 0) {
            const next = controlQueue.shift()!;
            await next().catch(() => {});
          }
        } finally {
          runningControl = false;
        }
      })();
    }
    return true;
  };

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

  const bumpActivity = (pullFrame = true) => {
    unchangedCount = 0;
    if (pullFrame) pendingPull = true;
    if (!pumping && !closed && ws.readyState === ws.OPEN) {
      scheduleFrame(33);
    }
  };

  const tickFrame = () => {
    frameTimer = null;
    if (closed || ws.readyState !== ws.OPEN) return;
    if (pumping || ws.bufferedAmount > 2 * 1024 * 1024) {
      scheduleFrame(120);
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
      scheduleFrame(300);
      return;
    }

    // Briefly yield during rapid keystrokes on software llvmpipe, then refresh quickly.
    const now = Date.now();
    if (wasReady && now - lastKeyAt < 40) {
      scheduleFrame(35);
      return;
    }

    const seq = vm.frameSeq;
    if (wasReady && seq === lastSeq) {
      if (pendingPull) {
        pendingPull = false;
        vm.requestFrame();
        scheduleFrame(45);
        return;
      }
      unchangedCount = Math.min(unchangedCount + 1, 10);
      // Avoid spinning the guest worker with vm.requestFrame() while completely idle.
      scheduleFrame(Math.min(500, 70 + unchangedCount * 45));
      return;
    }

    const frame = hosted.frame();
    if (!frame) {
      if (wasReady) {
        wasReady = false;
        lastSeq = -1;
        prevHashes = null;
        sendIdle();
      }
      scheduleFrame(220);
      return;
    }
    if (!wasReady) {
      wasReady = true;
      sendJson({ type: "ready", bootMs: hosted.bootMs, width: frame.width, height: frame.height });
    }
    lastSeq = seq;
    pendingPull = false;

    const { width, height } = frame;
    const rawBytes = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
    const cols = Math.ceil(width / TILE_SIZE);
    const rows = Math.ceil(height / TILE_SIZE);
    const totalTiles = cols * rows;
    const resized = !prevHashes || width !== lastW || height !== lastH || prevHashes.length !== totalTiles;
    const nextHashes = new Uint32Array(totalTiles);
    const dirtyTiles: Array<{ x: number; y: number; w: number; h: number }> = [];

    const alignedPixels =
      (frame.data.byteOffset & 3) === 0
        ? new Uint32Array(frame.data.buffer, frame.data.byteOffset, width * height)
        : new Uint32Array(Buffer.from(rawBytes).buffer, 0, width * height);

    let tileIdx = 0;
    for (let ty = 0; ty < rows; ty++) {
      const y = ty * TILE_SIZE;
      const th = Math.min(TILE_SIZE, height - y);
      for (let tx = 0; tx < cols; tx++) {
        const x = tx * TILE_SIZE;
        const tw = Math.min(TILE_SIZE, width - x);
        const h = hashTileU32(alignedPixels, width, x, y, tw, th);
        nextHashes[tileIdx] = h;
        if (resized || prevHashes![tileIdx] !== h) {
          dirtyTiles.push({ x, y, w: tw, h: th });
        }
        tileIdx++;
      }
    }

    if (dirtyTiles.length === 0) {
      unchangedCount = Math.min(unchangedCount + 1, 10);
      scheduleFrame(Math.min(500, 80 + unchangedCount * 45));
      return;
    }

    unchangedCount = 0;
    pumping = true;

    const sendFull = resized || dirtyTiles.length > Math.floor(totalTiles * 0.6);
    const payloadToCompress = sendFull ? Buffer.from(rawBytes) : packDirtyTiles(rawBytes, width, dirtyTiles);
    const tileCount = dirtyTiles.length;

    void deflateRawAsync(payloadToCompress, { level: 1 })
      .then(compressed => {
        if (closed || ws.readyState !== ws.OPEN) return;
        prevHashes = nextHashes;
        lastW = width;
        lastH = height;
        if (sendFull) {
          const pkt = Buffer.allocUnsafe(5 + compressed.byteLength);
          pkt[0] = 0x01;
          pkt.writeUInt16LE(width, 1);
          pkt.writeUInt16LE(height, 3);
          compressed.copy(pkt, 5);
          ws.send(pkt, { binary: true });
        } else {
          const pkt = Buffer.allocUnsafe(7 + compressed.byteLength);
          pkt[0] = 0x03;
          pkt.writeUInt16LE(width, 1);
          pkt.writeUInt16LE(height, 3);
          pkt.writeUInt16LE(tileCount, 5);
          compressed.copy(pkt, 7);
          ws.send(pkt, { binary: true });
        }
      })
      .catch(() => {})
      .finally(() => {
        pumping = false;
        scheduleFrame(33);
      });
  };

  scheduleFrame(180);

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
    if (type === "requestFullFrame") {
      lastSeq = -1;
      prevHashes = null;
      bumpActivity(true);
      return;
    }
    if (type === "key" && ev && hosted.ready) {
      const code = msg.code;
      const down = msg.down;
      if (typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 255 && typeof down === "boolean") {
        lastKeyAt = Date.now();
        ev.key(code, down);
        bumpActivity(true);
      }
      return;
    }
    if (type === "move" && ev && hosted.ready) {
      const x = msg.x;
      const y = msg.y;
      if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
        ev.moveTo(Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y)));
        bumpActivity(true);
      }
      return;
    }
    if (type === "button" && ev && hosted.ready) {
      const code = msg.code;
      const down = msg.down;
      if (typeof code === "number" && VALID_BUTTONS.has(code) && typeof down === "boolean") {
        ev.tabletButton(code, down);
        bumpActivity(true);
      }
      return;
    }
    if (type === "wheel" && ev && hosted.ready) {
      const clicks = msg.clicks;
      if (typeof clicks === "number" && Number.isFinite(clicks)) {
        ev.tabletWheel(Math.max(-10, Math.min(10, Math.round(clicks))));
        bumpActivity(true);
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
          prevHashes = null;
          sendJson({ type: "resized", ...applied });
          bumpActivity(true);
        }
      }
      return;
    }
    if (type === "setLayout" && isValidKeyboardLayout(msg.layout) && hosted.ready) {
      const layout = msg.layout;
      enqueueControl(async () => {
        const ok = await hosted.setKeyboardLayout(layout).catch(() => false);
        sendJson({ type: "layoutResult", ok, layout });
      });
      return;
    }
    if (type === "clipboardSet" && typeof msg.text === "string" && hosted.ready) {
      const text = msg.text.slice(0, 256 * 1024);
      const paste = msg.paste === true;
      enqueueControl(async () => {
        const ok = await hosted.setClipboard(text, paste).catch(() => false);
        sendJson({ type: "clipboardSetResult", ok, length: text.length });
        if (paste) bumpActivity(true);
      });
      return;
    }
    if (type === "clipboardGet" && hosted.ready) {
      enqueueControl(async () => {
        const text = await hosted.getClipboard().catch(() => null);
        sendJson({ type: "clipboardData", ok: text !== null, text: text ?? "" });
      });
      return;
    }
    if (type === "launchApp" && isValidAppAction(msg.app) && hosted.ready) {
      const app = msg.app;
      enqueueControl(async () => {
        const ok = await hosted.launchApp(app).catch(() => false);
        sendJson({ type: "launchResult", ok, app });
        bumpActivity(true);
      });
      return;
    }
    if (type === "listThemes" && hosted.ready) {
      enqueueControl(async () => {
        const result = await hosted
          .listThemes()
          .catch(() => ({ current: "tokyo-night", themes: ["tokyo-night"] }));
        sendJson({ type: "themes", ...result });
      });
      return;
    }
    if (type === "setTheme" && typeof msg.theme === "string" && hosted.ready) {
      const theme = msg.theme;
      enqueueControl(async () => {
        const ok = await hosted.setTheme(theme).catch(() => false);
        if (ok) {
          lastSeq = -1;
          prevHashes = null;
          bumpActivity(true);
        }
        sendJson({ type: "themeResult", ok, theme });
      });
    }
  });

  ws.on("close", () => {
    closed = true;
    controlQueue.length = 0;
    if (frameTimer) clearTimeout(frameTimer);
    clearInterval(statsTimer);
    disks.peekHosted(owner, token)?.vm?.evdev?.releaseAll();
  });
}
