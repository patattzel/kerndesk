// Adapted from Kernbox (patattzel/kernbox @ 5f04c14), copyright (c) 2026 Kernbox Contributors. MIT.
import crypto from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

// Wisp v1 packet types (Mercury Workshop Wisp protocol)
const PACKET_CONNECT = 0x01;
const PACKET_DATA = 0x02;
const PACKET_CONTINUE = 0x03;
const PACKET_CLOSE = 0x04;

const STREAM_TYPE_TCP = 0x01;
const STREAM_TYPE_UDP = 0x02;

const UDP_IDLE_TIMEOUT_MS = 90_000;

const CLOSE_REASON_UNKNOWN = 0x01;
const CLOSE_REASON_VOLUNTARY = 0x02;
const CLOSE_REASON_NETWORK_ERROR = 0x03;
const CLOSE_REASON_INVALID_INFO = 0x41;
const CLOSE_REASON_UNREACHABLE = 0x42;
const CLOSE_REASON_TIMEOUT = 0x43;
const CLOSE_REASON_REFUSED = 0x44;
const CLOSE_REASON_BLOCKED = 0x48;

const INITIAL_BUFFER_PACKETS = 128;
const CREDIT_REFILL_BATCH = 16;
const WS_HIGH_WATER_BYTES = 512 * 1024;
const WS_LOW_WATER_BYTES = 128 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_STREAMS_PER_CLIENT = 128;
const BLOCKED_PUBLIC_PORTS = new Set([25]);

function parseIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split(".").map(n => Number.parseInt(n, 10));
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918 / Docker / Cloudron)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map(n => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (isZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    if (isZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
      return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    if (g[0] === 0x2002) {
      return isBlockedIpv4Octets((g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff);
    }
    if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo (2001::/32)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // Documentation (2001:db8::/32)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function makePacket(type: number, streamId: number, payload?: Uint8Array): Buffer {
  const buf = Buffer.allocUnsafe(5 + (payload?.byteLength ?? 0));
  buf[0] = type;
  buf.writeUInt32LE(streamId, 1);
  if (payload && payload.byteLength > 0) buf.set(payload, 5);
  return buf;
}

function makeContinuePacket(streamId: number, bufferRemaining: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(bufferRemaining, 0);
  return makePacket(PACKET_CONTINUE, streamId, payload);
}

function makeClosePacket(streamId: number, reason: number): Buffer {
  return makePacket(PACKET_CLOSE, streamId, Buffer.from([reason]));
}

interface StreamEntry {
  socket: net.Socket | null;
  udpSocket: dgram.Socket | null;
  udpConnected: boolean;
  udpTimer: NodeJS.Timeout | null;
  closed: boolean;
  connected: boolean;
  waitingDrain: boolean;
  pausedForWs: boolean;
  creditsSinceContinue: number;
  pendingWrites: Buffer[];
}

export interface SafeWispServerOptions {
  allowPrivateNetwork?: boolean;
  log?: (msg: string) => void;
}

/**
 * In-process SSRF-safe Wisp v1 relay bound strictly to 127.0.0.1 with an
 * ephemeral port and per-process 256-bit secret token. Resolves DNS on the host
 * and blocks loopback, RFC1918, metadata, NAT64, 6to4, Teredo, SMTP port 25,
 * and Cloudron-internal IP ranges before opening TCP or UDP sockets, with
 * bidirectional TCP/WebSocket backpressure to keep memory bounded.
 */
export class SafeWispServer {
  private readonly allowPrivateNetwork: boolean;
  private readonly log: (msg: string) => void;
  private readonly token: string;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 0;

  constructor(opts: SafeWispServerOptions = {}) {
    this.allowPrivateNetwork = Boolean(opts.allowPrivateNetwork);
    this.log = opts.log ?? (() => {});
    this.token = crypto.randomBytes(32).toString("hex");
  }

  get started(): boolean {
    return this.port > 0;
  }

  get url(): string {
    if (!this.port) throw new Error("SafeWispServer is not started");
    return `ws://127.0.0.1:${this.port}/`;
  }

  get headers(): Record<string, string> {
    return { "x-kerndesk-wisp-token": this.token };
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

    this.server.on("upgrade", (req, socket, head) => {
      const provided = req.headers["x-kerndesk-wisp-token"];
      const ok =
        typeof provided === "string" &&
        provided.length === this.token.length &&
        crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(this.token));
      if (!ok) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, ws => this.handleClient(ws));
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") this.port = addr.port;
        resolve();
      });
    });
    this.log(`[wisp] SSRF-safe relay listening on 127.0.0.1:${this.port} (privateNet=${this.allowPrivateNetwork})`);
  }

  async close(): Promise<void> {
    if (this.wss) {
      for (const client of this.wss.clients) client.terminate();
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
      this.port = 0;
    }
  }

  handleClient(ws: WebSocket): void {
    const streams = new Map<number, StreamEntry>();

    const resumePausedStreams = () => {
      if (ws.readyState !== ws.OPEN || ws.bufferedAmount > WS_LOW_WATER_BYTES) return;
      for (const entry of streams.values()) {
        if (entry.pausedForWs && entry.socket && !entry.closed) {
          entry.pausedForWs = false;
          entry.socket.resume();
        }
      }
    };

    const sendSafe = (buf: Buffer, entryForBackpressure?: StreamEntry): void => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(buf, () => {
        resumePausedStreams();
      });
      if (entryForBackpressure?.socket && !entryForBackpressure.pausedForWs && ws.bufferedAmount > WS_HIGH_WATER_BYTES) {
        entryForBackpressure.pausedForWs = true;
        entryForBackpressure.socket.pause();
      }
    };

    const closeStream = (streamId: number, reason: number, notifyClient: boolean): void => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed) return;
      entry.closed = true;
      streams.delete(streamId);
      entry.pendingWrites.length = 0;
      if (entry.socket) {
        entry.socket.destroy();
        entry.socket = null;
      }
      if (entry.udpTimer) {
        clearTimeout(entry.udpTimer);
        entry.udpTimer = null;
      }
      if (entry.udpSocket) {
        try { entry.udpSocket.close(); } catch { /* ignore */ }
        entry.udpSocket = null;
        entry.udpConnected = false;
      }
      if (notifyClient) sendSafe(makeClosePacket(streamId, reason));
    };

    sendSafe(makeContinuePacket(0, INITIAL_BUFFER_PACKETS));

    ws.on("message", raw => {
      const msg = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      if (msg.byteLength < 5) return;
      const type = msg[0];
      const streamId = msg.readUInt32LE(1);
      const payload = msg.subarray(5);

      if (type === PACKET_CONNECT) {
        if (streams.size >= MAX_STREAMS_PER_CLIENT || streams.has(streamId) || payload.byteLength < 4) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        const streamType = payload[0];
        const port = payload.readUInt16LE(1);
        const hostname = payload.subarray(3).toString("utf8").trim();
        if (
          (streamType !== STREAM_TYPE_TCP && streamType !== STREAM_TYPE_UDP) ||
          port < 1 || port > 65535 || !hostname || hostname.length > 255
        ) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        if (!this.allowPrivateNetwork && BLOCKED_PUBLIC_PORTS.has(port)) {
          this.log(`[wisp] blocked outbound connection to restricted port ${hostname}:${port}`);
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_BLOCKED));
          return;
        }
        const entry: StreamEntry = {
          socket: null,
          udpSocket: null,
          udpConnected: false,
          udpTimer: null,
          closed: false,
          connected: false,
          waitingDrain: false,
          pausedForWs: false,
          creditsSinceContinue: 0,
          pendingWrites: [],
        };
        streams.set(streamId, entry);
        if (streamType === STREAM_TYPE_UDP) {
          void this.openUdpStream(streamId, hostname, port, entry, sendSafe, closeStream);
        } else {
          void this.openTcpStream(streamId, hostname, port, entry, sendSafe, closeStream);
        }
        return;
      }

      if (type === PACKET_DATA) {
        const entry = streams.get(streamId);
        if (!entry || entry.closed) return;
        const copy = Buffer.from(payload);
        if (!entry.connected) {
          if (entry.pendingWrites.length >= INITIAL_BUFFER_PACKETS) {
            // Never drop TCP bytes silently — close the stream cleanly on overflow.
            closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
            return;
          }
          entry.pendingWrites.push(copy);
        } else if (entry.socket) {
          const ok = entry.socket.write(copy);
          if (!ok) {
            entry.waitingDrain = true;
          } else {
            entry.creditsSinceContinue += 1;
            if (entry.creditsSinceContinue >= CREDIT_REFILL_BATCH) {
              entry.creditsSinceContinue = 0;
              sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
            }
          }
        } else if (entry.udpSocket && entry.udpConnected) {
          this.touchUdpTimer(entry, streamId, closeStream);
          entry.udpSocket.send(copy, err => {
            if (err && !entry.closed) closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
          });
        }
        return;
      }

      if (type === PACKET_CLOSE) {
        closeStream(streamId, CLOSE_REASON_VOLUNTARY, false);
      }
    });

    ws.on("close", () => {
      for (const streamId of [...streams.keys()]) closeStream(streamId, CLOSE_REASON_VOLUNTARY, false);
    });
    ws.on("error", () => {
      for (const streamId of [...streams.keys()]) closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, false);
    });
  }

  private touchUdpTimer(
    entry: StreamEntry,
    streamId: number,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): void {
    if (entry.udpTimer) clearTimeout(entry.udpTimer);
    entry.udpTimer = setTimeout(() => closeStream(streamId, CLOSE_REASON_VOLUNTARY, true), UDP_IDLE_TIMEOUT_MS);
    entry.udpTimer.unref?.();
  }

  private async resolveSafeTarget(
    hostname: string,
    port: number
  ): Promise<{ ip: string; family: 4 | 6 } | { blocked: boolean }> {
    try {
      const literalFamily = net.isIP(hostname);
      if (literalFamily === 4 || literalFamily === 6) {
        if (!this.allowPrivateNetwork && isBlockedIp(hostname)) {
          this.log(`[wisp] blocked direct connection to private IP ${hostname}:${port}`);
          return { blocked: true };
        }
        return { ip: hostname, family: literalFamily };
      }
      const results = await dns.lookup(hostname, { all: true, verbatim: false });
      if (!results.length) return { blocked: false };
      const allowed = this.allowPrivateNetwork ? results : results.filter(r => !isBlockedIp(r.address));
      if (!allowed.length) {
        this.log(`[wisp] blocked connection to ${hostname}:${port} (resolved to private IP)`);
        return { blocked: true };
      }
      const preferred = allowed.find(r => r.family === 4) ?? allowed[0];
      return { ip: preferred.address, family: preferred.family === 6 ? 6 : 4 };
    } catch {
      return { blocked: false };
    }
  }

  private async openUdpStream(
    streamId: number,
    hostname: string,
    port: number,
    entry: StreamEntry,
    sendSafe: (buf: Buffer, entryForBackpressure?: StreamEntry) => void,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): Promise<void> {
    const resolved = await this.resolveSafeTarget(hostname, port);
    if (entry.closed) return;
    if ("blocked" in resolved) {
      closeStream(streamId, resolved.blocked ? CLOSE_REASON_BLOCKED : CLOSE_REASON_UNREACHABLE, true);
      return;
    }

    const sock = dgram.createSocket(resolved.family === 6 ? "udp6" : "udp4");
    entry.udpSocket = sock;
    this.touchUdpTimer(entry, streamId, closeStream);

    sock.on("message", msg => {
      if (entry.closed) return;
      this.touchUdpTimer(entry, streamId, closeStream);
      sendSafe(makePacket(PACKET_DATA, streamId, msg));
    });
    sock.on("error", () => closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true));
    sock.on("close", () => {
      if (!entry.closed) closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
    });

    // Connect UDP socket so the kernel rejects datagrams from any other remote peer.
    sock.connect(port, resolved.ip, () => {
      if (entry.closed) return;
      entry.udpConnected = true;
      entry.connected = true;
      for (const chunk of entry.pendingWrites) {
        sock.send(chunk, sendErr => {
          if (sendErr && !entry.closed) closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
        });
      }
      entry.pendingWrites.length = 0;
    });
  }

  private async openTcpStream(
    streamId: number,
    hostname: string,
    port: number,
    entry: StreamEntry,
    sendSafe: (buf: Buffer, entryForBackpressure?: StreamEntry) => void,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): Promise<void> {
    const resolved = await this.resolveSafeTarget(hostname, port);
    if (entry.closed) return;
    if ("blocked" in resolved) {
      closeStream(streamId, resolved.blocked ? CLOSE_REASON_BLOCKED : CLOSE_REASON_UNREACHABLE, true);
      return;
    }

    const sock = net.connect({ host: resolved.ip, port, family: resolved.family, noDelay: true });
    entry.socket = sock;
    const timer = setTimeout(() => closeStream(streamId, CLOSE_REASON_TIMEOUT, true), CONNECT_TIMEOUT_MS);

    sock.on("connect", () => {
      clearTimeout(timer);
      if (entry.closed) {
        sock.destroy();
        return;
      }
      entry.connected = true;
      let flushed = true;
      for (const chunk of entry.pendingWrites) {
        flushed = sock.write(chunk) && flushed;
      }
      entry.pendingWrites.length = 0;
      if (flushed) {
        sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
      } else {
        entry.waitingDrain = true;
      }
    });

    sock.on("drain", () => {
      if (entry.closed || !entry.waitingDrain) return;
      entry.waitingDrain = false;
      entry.creditsSinceContinue = 0;
      sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
    });

    sock.on("data", chunk => {
      if (entry.closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const maxChunk = 32768;
      for (let off = 0; off < buf.byteLength; off += maxChunk) {
        sendSafe(makePacket(PACKET_DATA, streamId, buf.subarray(off, Math.min(off + maxChunk, buf.byteLength))), entry);
      }
    });

    sock.on("end", () => {
      clearTimeout(timer);
      closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
    });

    sock.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const reason =
        err.code === "ECONNREFUSED"
          ? CLOSE_REASON_REFUSED
          : err.code === "ETIMEDOUT"
            ? CLOSE_REASON_TIMEOUT
            : err.code === "EHOSTUNREACH" || err.code === "ENETUNREACH"
              ? CLOSE_REASON_UNREACHABLE
              : CLOSE_REASON_NETWORK_ERROR;
      closeStream(streamId, reason, true);
    });

    sock.on("close", () => {
      clearTimeout(timer);
      if (!entry.closed) closeStream(streamId, CLOSE_REASON_UNKNOWN, true);
    });
  }
}
