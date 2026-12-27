// Adapted from Kernbox (patattzel/kernbox @ 5f04c14), copyright (c) 2026 Kernbox Contributors. MIT.
import type { Duplex } from "node:stream";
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
const MAX_STREAMS_PER_CLIENT = 48;
const publicDns = new Set(["1.1.1.1", "8.8.8.8", "9.9.9.9", "1.0.0.1", "8.8.4.4"]);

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
        const octets = tok.split(".").map((n) => Number.parseInt(n, 10));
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
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    // Only global unicast. Exclude tunnelling, translation and documentation prefixes.
    return (
      (g[0] & 0xe000) !== 0x2000 ||
      g[0] === 0x2002 ||
      (g[0] === 0x2001 && (g[1] < 0x200 || g[1] === 0xdb8)) ||
      g[0] === 0x3fff
    );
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

export class SafeWispServer {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  private readonly clients = new Map<string, WebSocket>();

  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, owner: string, valid: () => boolean) {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.clients.get(owner)?.terminate();
      this.clients.set(owner, ws);
      const timer = setInterval(() => {
        if (!valid()) ws.terminate();
      }, 3000);
      timer.unref();
      ws.once("close", () => {
        clearInterval(timer);
        if (this.clients.get(owner) === ws) this.clients.delete(owner);
      });
      this.handleClient(ws, valid);
    });
  }

  close() {
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }

  private handleClient(ws: WebSocket, valid: () => boolean): void {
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
      if (ws.bufferedAmount > 8 * WS_HIGH_WATER_BYTES) return ws.terminate();
      ws.send(buf, () => {
        resumePausedStreams();
      });
      if (
        entryForBackpressure?.socket &&
        !entryForBackpressure.pausedForWs &&
        ws.bufferedAmount > WS_HIGH_WATER_BYTES
      ) {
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
        try {
          entry.udpSocket.close();
        } catch {
          /* ignore */
        }
        entry.udpSocket = null;
        entry.udpConnected = false;
      }
      if (notifyClient) sendSafe(makeClosePacket(streamId, reason));
    };

    sendSafe(makeContinuePacket(0, INITIAL_BUFFER_PACKETS));

    ws.on("message", (raw) => {
      if (!valid()) return ws.terminate();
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
          port < 1 ||
          port > 65535 ||
          !hostname ||
          hostname.length > 255
        ) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        if (
          streamType === STREAM_TYPE_TCP ? port !== 80 && port !== 443 : port !== 53 || !publicDns.has(hostname)
        ) {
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
          if (entry.pendingWrites.length >= 16) {
            // Never drop TCP bytes silently — close the stream cleanly on overflow.
            closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
            return;
          }
          entry.pendingWrites.push(copy);
        } else if (entry.socket) {
          if (entry.socket.writableLength > 2 * 1024 * 1024)
            return closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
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
          entry.udpSocket.send(copy, (err) => {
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
    closeStream: (id: number, reason: number, notifyClient: boolean) => void,
  ): void {
    if (entry.udpTimer) clearTimeout(entry.udpTimer);
    entry.udpTimer = setTimeout(() => closeStream(streamId, CLOSE_REASON_VOLUNTARY, true), UDP_IDLE_TIMEOUT_MS);
    entry.udpTimer.unref?.();
  }

  private async resolveSafeTarget(
    hostname: string,
    port: number,
  ): Promise<{ ip: string; family: 4 | 6 } | { blocked: boolean }> {
    try {
      const literalFamily = net.isIP(hostname);
      if (literalFamily === 4 || literalFamily === 6) {
        if (isBlockedIp(hostname)) {
          return { blocked: true };
        }
        return { ip: hostname, family: literalFamily };
      }
      const results = await dns.lookup(hostname, { all: true, verbatim: false });
      if (!results.length) return { blocked: false };
      const allowed = results.filter((r) => !isBlockedIp(r.address));
      if (!allowed.length) {
        return { blocked: true };
      }
      const preferred = allowed.find((r) => r.family === 4) ?? allowed[0];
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
    closeStream: (id: number, reason: number, notifyClient: boolean) => void,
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

    sock.on("message", (msg) => {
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
        sock.send(chunk, (sendErr) => {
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
    closeStream: (id: number, reason: number, notifyClient: boolean) => void,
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

    sock.on("data", (chunk) => {
      if (entry.closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const maxChunk = 32768;
      for (let off = 0; off < buf.byteLength; off += maxChunk) {
        sendSafe(
          makePacket(PACKET_DATA, streamId, buf.subarray(off, Math.min(off + maxChunk, buf.byteLength))),
          entry,
        );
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
