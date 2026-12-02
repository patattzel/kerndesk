import { IdbStore } from "unkernel/web";
import { attachInput, sendKeyChord, type DesktopInput, type SuperAliasMode } from "./display.js";
import type { DesktopKeyboardLayout } from "./desktop-keys.js";

export type Runtime = {
  mode: "browser" | "cloudron";
  storage: "local" | "server";
  wisp?: boolean;
  omarchyAvailable?: boolean;
};

export type DesktopServerStatus = {
  active: boolean;
  mode: "browser" | "cloudron";
  ready: boolean;
  error?: string;
  bootMs?: number;
  startedAt?: number;
  canReconnect: boolean;
};

export type GuestStats = {
  uptimeMs: number;
  bootMs?: number;
  memoryMiB: number;
  cpus: number;
  netRxBytes: number;
  netTxBytes: number;
  diskReads: number;
  diskWrites: number;
};

export type OmarchyAppAction =
  | "launcher"
  | "terminal"
  | "files"
  | "browser"
  | "editor"
  | "monitor"
  | "office"
  | "wallpaper"
  | "close";

const maxTransfer = 2 * 1024 * 1024;
const api = "/api/desktop";
const PAGE_SIZE = 4096;

async function checked(response: Response) {
  if (response.ok) return response;
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  throw new Error(payload?.error ?? `Cloudron desktop request failed (${response.status}).`);
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  void writer.write(compressed as unknown as BufferSource).then(() => writer.close());
  const out = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(out);
}

/** Fast deterministic 64-bit FNV-1a hash for incremental 4 KiB block delta tracking. */
function hashBlock64(data: Uint8Array): bigint {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < data.length; i++) {
    h ^= BigInt(data[i]);
    h = (h * prime) & mask;
  }
  return h ^ (BigInt(data.length) << 48n);
}

export class DesktopConnection {
  private closing?: Promise<boolean>;
  private constructor(
    readonly token: string,
    readonly size: number,
    readonly reconnected: boolean,
    readonly ready: boolean,
    readonly bootMs?: number,
    readonly etag?: string
  ) {}

  static async status(): Promise<DesktopServerStatus | null> {
    const response = await fetch(`${api}/status`, { cache: "no-store" });
    if (!response.ok) return null;
    return (await response.json()) as DesktopServerStatus;
  }

  static async open(opts: { reconnect?: boolean; width?: number; height?: number } = {}) {
    const response = await checked(
      await fetch(`${api}/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(opts),
        signal: AbortSignal.timeout(30_000),
      })
    );
    const data = (await response.json()) as {
      token: string;
      size: number;
      etag?: string;
      reconnected?: boolean;
      ready?: boolean;
      bootMs?: number;
    };
    return new DesktopConnection(
      data.token,
      data.size,
      Boolean(data.reconnected),
      Boolean(data.ready),
      data.bootMs,
      data.etag
    );
  }

  wsDisplayUrl(): string {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws/desktop/display?token=${encodeURIComponent(this.token)}`;
  }

  /**
   * Lease-scoped virtual disk URL for Unkernel's worker-mode HttpDisk.
   * Scoping the URL to the active lease enforces server-side single-writer
   * fencing on reads and ensures stale IndexedDB overlays from crashed or
   * multi-device sessions are automatically discarded by HttpDisk.
   */
  diskImageUrl(): string {
    return `${location.origin}${api}/disk-image?lease=${encodeURIComponent(this.token)}`;
  }

  async request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set("X-KernDesk-Lease", this.token);
    return checked(
      await fetch(api + path, {
        ...options,
        headers,
        cache: "no-store",
        signal: AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(45_000)]),
      })
    );
  }

  async uploadFile(name: string, bytes: Uint8Array): Promise<string> {
    const response = await this.request("/upload", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-KernDesk-Filename": encodeURIComponent(name),
      },
      body: Uint8Array.from(bytes),
    });
    const data = (await response.json()) as { path?: string };
    return data.path ?? `~/Downloads/${name}`;
  }

  heartbeat(onFailure: (error: unknown) => void) {
    const id = window.setInterval(() => {
      void this.request("/session").catch(error => {
        clearInterval(id);
        onFailure(error);
      });
    }, 20_000);
    return () => clearInterval(id);
  }

  close() {
    return (this.closing ??= this.request("/session", { method: "DELETE" }).then(
      async response => ((await response.json()) as { clean: boolean }).clean
    ));
  }
}

export interface OverlaySyncResult {
  blocksSynced: number;
  bytesSynced: number;
}

export interface OverlaySyncOptions {
  clearAfterSync?: boolean;
  /**
   * Optional quiesce wrapper (e.g. fsfreeze /data) executed strictly around
   * the single-transaction IndexedDB snapshot so live checkpoints are
   * crash-consistent without blocking the guest during network upload.
   */
  withQuiesce?: <T>(capture: () => Promise<T>) => Promise<T>;
}

/**
 * Tracks 64-bit block hashes across a browser session and commits ONLY newly
 * modified 4 KiB blocks to Cloudron via the atomic staged sync protocol
 * (/sync/begin -> PUT /sync/:id -> /sync/:id/commit).
 */
export class CloudOverlaySyncer {
  private readonly committedHashes = new Map<number, bigint>();

  async sync(
    storeName: string,
    connection: DesktopConnection,
    opts: OverlaySyncOptions = {}
  ): Promise<OverlaySyncResult> {
    if (typeof indexedDB === "undefined") return { blocksSynced: 0, bytesSynced: 0 };
    const store = new IdbStore(storeName);

    try {
      const captureSnapshot = async () => store.readAll();
      const snapshot = opts.withQuiesce ? await opts.withQuiesce(captureSnapshot) : await captureSnapshot();

      // Diff snapshot against already-committed block hashes in memory.
      const dirtyEntries: Array<[number, Uint8Array, bigint]> = [];
      for (const [blockIdx, data] of snapshot) {
        const hash = hashBlock64(data);
        if (this.committedHashes.get(blockIdx) !== hash) {
          dirtyEntries.push([blockIdx, data, hash]);
        }
      }

      if (dirtyEntries.length === 0) {
        if (opts.clearAfterSync) {
          await store.clear();
          this.committedHashes.clear();
        }
        return { blocksSynced: 0, bytesSynced: 0 };
      }

      dirtyEntries.sort((a, b) => a[0] - b[0]);

      const beginRes = await connection.request("/sync/begin", { method: "POST" });
      const { syncId } = (await beginRes.json()) as { syncId: string };
      let committed = false;
      const maxBlocksPerChunk = Math.floor(maxTransfer / PAGE_SIZE);
      let blocksSynced = 0;
      let bytesSynced = 0;

      try {
        let runStart = -1;
        let runBlocks: Uint8Array[] = [];

        const stageRun = async () => {
          if (runStart < 0 || runBlocks.length === 0) return;
          const offset = runStart * PAGE_SIZE;
          const maxBytes = Math.min(runBlocks.length * PAGE_SIZE, connection.size - offset);
          if (maxBytes <= 0) {
            runStart = -1;
            runBlocks = [];
            return;
          }
          const payload = new Uint8Array(maxBytes);
          for (let i = 0; i < runBlocks.length; i++) {
            const block = runBlocks[i];
            const dst = i * PAGE_SIZE;
            if (dst >= maxBytes) break;
            if (block.length > 0) {
              payload.set(block.subarray(0, Math.min(block.length, maxBytes - dst)), dst);
            }
          }
          await connection.request(`/sync/${encodeURIComponent(syncId)}?offset=${offset}&length=${payload.length}`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: payload,
          });
          blocksSynced += runBlocks.length;
          bytesSynced += payload.length;
          runStart = -1;
          runBlocks = [];
        };

        for (const [blockIdx, data] of dirtyEntries) {
          if (
            runStart >= 0 &&
            (blockIdx !== runStart + runBlocks.length || runBlocks.length >= maxBlocksPerChunk)
          ) {
            await stageRun();
          }
          if (runStart < 0) runStart = blockIdx;
          runBlocks.push(data);
        }
        await stageRun();

        await connection.request(`/sync/${encodeURIComponent(syncId)}/commit`, { method: "POST" });
        committed = true;

        for (const [blockIdx, , hash] of dirtyEntries) {
          this.committedHashes.set(blockIdx, hash);
        }
        if (opts.clearAfterSync) {
          await store.clear();
          this.committedHashes.clear();
        }
        return { blocksSynced, bytesSynced };
      } finally {
        if (!committed) {
          await connection.request(`/sync/${encodeURIComponent(syncId)}`, { method: "DELETE" }).catch(() => {});
        }
      }
    } finally {
      await store.close();
    }
  }
}

type InputEvent = ["key" | "button", number, boolean] | ["move", number, number] | ["wheel", number] | ["release"];

export interface HostedDisplayCallbacks {
  onFrame: () => void;
  onError: (error: unknown) => void;
  onMetrics?: (metrics: { fps: number; width: number; height: number; transport: "ws" | "http" }) => void;
  onStats?: (stats: GuestStats) => void;
  onThemes?: (data: { current: string; themes: string[] }) => void;
  onClipboardData?: (text: string) => void;
  onNotice?: (message: string, kind?: "info" | "success" | "error") => void;
  getSuperAlias?: () => SuperAliasMode;
  getStickySuper?: () => boolean;
  onStickySuperConsumed?: () => void;
}

export interface HostedDisplayHandle {
  detach: () => void;
  setLayout: (layout: DesktopKeyboardLayout) => void;
  sendClipboard: (text: string, paste: boolean) => void;
  requestClipboard: () => void;
  launchApp: (app: OmarchyAppAction) => void;
  listThemes: () => void;
  setTheme: (theme: string) => void;
  resize: (width: number, height: number) => void;
  releaseAll: () => void;
  sendChord: (codes: readonly number[]) => Promise<void>;
}

export function attachHostedDisplay(
  connection: DesktopConnection,
  canvas: HTMLCanvasElement,
  onFrameOrCallbacks: HostedDisplayCallbacks | (() => void),
  onErrorFallback?: (error: unknown) => void
): HostedDisplayHandle {
  const cb: HostedDisplayCallbacks =
    typeof onFrameOrCallbacks === "function"
      ? { onFrame: onFrameOrCallbacks, onError: onErrorFallback ?? (() => {}) }
      : onFrameOrCallbacks;

  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  const lifetime = new AbortController();
  let ws: WebSocket | null = null;
  let useHttpFallback = false;
  let framesTimer = 0;
  let inputTimer = 0;
  let posting = false;
  let decoding = false;
  const pendingFrames: Uint8Array[] = [];
  let queue: InputEvent[] = [];
  let frameCount = 0;
  let lastFpsAt = performance.now();
  let lastMoveSent = 0;

  const report = (error: unknown) => {
    if (!lifetime.signal.aborted) cb.onError(error);
  };

  const recordFrame = (width: number, height: number, transport: "ws" | "http") => {
    cb.onFrame();
    frameCount += 1;
    const now = performance.now();
    if (now - lastFpsAt >= 1000) {
      const fps = Math.round((frameCount * 1000) / Math.max(1, now - lastFpsAt));
      frameCount = 0;
      lastFpsAt = now;
      cb.onMetrics?.({ fps, width, height, transport });
    }
  };

  const drawPixels = (width: number, height: number, pixels: Uint8ClampedArray, transport: "ws" | "http") => {
    if (width < 1 || height < 1 || pixels.length !== width * height * 4) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
    recordFrame(width, height, transport);
  };

  const drawDirtyTiles = (width: number, height: number, tileCount: number, raw: Uint8Array) => {
    if (width < 1 || height < 1) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let pos = 0;
    for (let i = 0; i < tileCount; i++) {
      if (pos + 8 > raw.byteLength) break;
      const x = dv.getUint16(pos, true);
      const y = dv.getUint16(pos + 2, true);
      const tw = dv.getUint16(pos + 4, true);
      const th = dv.getUint16(pos + 6, true);
      pos += 8;
      const byteLen = tw * th * 4;
      if (tw < 1 || th < 1 || pos + byteLen > raw.byteLength) break;
      const tilePixels = new Uint8ClampedArray(raw.buffer, raw.byteOffset + pos, byteLen);
      ctx.putImageData(new ImageData(tilePixels as Uint8ClampedArray<ArrayBuffer>, tw, th), x, y);
      pos += byteLen;
    }
    recordFrame(width, height, "ws");
  };

  const drainFrames = async (socket: WebSocket) => {
    if (decoding) return;
    decoding = true;
    try {
      while (!lifetime.signal.aborted && ws === socket && pendingFrames.length > 0) {
        const buf = pendingFrames.shift()!;
        const pktType = buf[0];
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const width = dv.getUint16(1, true);
        const height = dv.getUint16(3, true);
        const tileCount = pktType === 0x03 && buf.byteLength >= 7 ? dv.getUint16(5, true) : 0;
        const compressed = buf.subarray(pktType === 0x03 ? 7 : 5);
        try {
          const raw = await inflateRaw(compressed);
          if (lifetime.signal.aborted || ws !== socket) return;
          if (pktType === 0x03) {
            drawDirtyTiles(width, height, tileCount, raw);
          } else {
            drawPixels(width, height, new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength), "ws");
          }
        } catch {
          if (pktType === 0x03) {
            pendingFrames.length = 0;
            sendWsJson({ type: "requestFullFrame" });
          }
        }
      }
    } finally {
      decoding = false;
    }
  };

  const sendWsJson = (payload: unknown): boolean => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };

  async function flushHttpInput() {
    inputTimer = 0;
    if (posting || lifetime.signal.aborted || !queue.length) return;
    posting = true;
    const batch = queue;
    queue = [];
    try {
      await connection.request("/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
        signal: lifetime.signal,
      });
    } catch (error) {
      report(error);
    } finally {
      posting = false;
      if (queue.length && !lifetime.signal.aborted) inputTimer = window.setTimeout(() => void flushHttpInput(), 16);
    }
  }

  function queueHttpInput(event: InputEvent) {
    if (lifetime.signal.aborted) return;
    if (event[0] === "move" && queue.at(-1)?.[0] === "move") queue[queue.length - 1] = event;
    else queue.push(event);
    if (queue.length > 96) queue = [["release"], event];
    if (!inputTimer && !posting) inputTimer = window.setTimeout(() => void flushHttpInput(), 16);
  }

  const input: DesktopInput = {
    key: (code, down) => {
      if (!useHttpFallback && sendWsJson({ type: "key", code, down })) return;
      queueHttpInput(["key", code, down]);
    },
    tabletButton: (code, down) => {
      if (!useHttpFallback && sendWsJson({ type: "button", code, down })) return;
      queueHttpInput(["button", code, down]);
    },
    moveTo: (x, y) => {
      const nx = Math.max(0, Math.min(1, x));
      const ny = Math.max(0, Math.min(1, y));
      const now = performance.now();
      if (!useHttpFallback && ws?.readyState === WebSocket.OPEN) {
        if (now - lastMoveSent < 16) return;
        lastMoveSent = now;
        ws.send(JSON.stringify({ type: "move", x: nx, y: ny }));
        return;
      }
      queueHttpInput(["move", nx, ny]);
    },
    tabletWheel: delta => {
      if (!delta) return;
      const clicks = Math.sign(delta);
      if (!useHttpFallback && sendWsJson({ type: "wheel", clicks })) return;
      queueHttpInput(["wheel", clicks]);
    },
    releaseAll: () => {
      if (!useHttpFallback && sendWsJson({ type: "releaseAll" })) return;
      queueHttpInput(["release"]);
    },
  };

  const detachInput = attachInput(canvas, input, {
    onPaste: text => {
      sendWsJson({ type: "clipboardSet", text, paste: true });
    },
    onCopyShortcut: () => {
      sendWsJson({ type: "clipboardGet" });
    },
    getSuperAlias: cb.getSuperAlias,
    getStickySuper: cb.getStickySuper,
    onStickySuperConsumed: cb.onStickySuperConsumed,
  });

  async function drawHttpLoop() {
    try {
      const response = await connection.request("/frame", { signal: lifetime.signal });
      if (response.status !== 204) {
        const width = Number(response.headers.get("X-KernDesk-Width"));
        const height = Number(response.headers.get("X-KernDesk-Height"));
        const pixels = new Uint8ClampedArray(await response.arrayBuffer());
        drawPixels(width, height, pixels, "http");
      }
      if (!lifetime.signal.aborted) framesTimer = window.setTimeout(() => void drawHttpLoop(), 80);
    } catch (error) {
      report(error);
    }
  }

  function startHttpFallback() {
    if (useHttpFallback || lifetime.signal.aborted) return;
    useHttpFallback = true;
    void drawHttpLoop();
  }

  // Primary transport: WebSocket binary deflate-raw full-frame (0x01) + dirty-tile delta (0x03) stream
  try {
    const socket = new WebSocket(connection.wsDisplayUrl());
    socket.binaryType = "arraybuffer";
    ws = socket;
    let opened = false;

    socket.onopen = () => {
      opened = true;
      cb.onMetrics?.({ fps: 0, width: canvas.width, height: canvas.height, transport: "ws" });
    };

    socket.onmessage = ev => {
      if (lifetime.signal.aborted || ws !== socket) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === "error" && typeof msg.message === "string") {
            report(new Error(msg.message));
          } else if (msg.type === "stats" && msg.stats) {
            cb.onStats?.(msg.stats as GuestStats);
          } else if (msg.type === "themes" && Array.isArray(msg.themes)) {
            cb.onThemes?.({
              current: typeof msg.current === "string" ? msg.current : "tokyo-night",
              themes: msg.themes as string[],
            });
          } else if (msg.type === "clipboardData" && typeof msg.text === "string") {
            cb.onClipboardData?.(msg.text);
          } else if (msg.type === "clipboardSetResult") {
            if (msg.ok) cb.onNotice?.(`Pasted ${msg.length ?? 0} chars to desktop`, "success");
            else cb.onNotice?.("Could not paste to Wayland clipboard", "error");
          } else if (msg.type === "layoutResult") {
            if (msg.ok) cb.onNotice?.(`Keyboard layout → ${String(msg.layout).toUpperCase()}`, "success");
          } else if (msg.type === "themeResult") {
            if (msg.ok) cb.onNotice?.(`Theme → ${msg.theme}`, "success");
            else cb.onNotice?.(`Theme switch failed (${msg.theme})`, "error");
          }
        } catch {
          // ignore malformed control message
        }
        return;
      }

      if (!(ev.data instanceof ArrayBuffer)) return;
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 5) return;
      const pktType = buf[0];
      if (pktType !== 0x01 && pktType !== 0x03) return;
      if (pktType === 0x01) {
        // A full keyframe supersedes all queued prior deltas/frames.
        pendingFrames.length = 0;
        pendingFrames.push(buf);
      } else {
        if (pendingFrames.length >= 16) {
          pendingFrames.length = 0;
          sendWsJson({ type: "requestFullFrame" });
          return;
        }
        pendingFrames.push(buf);
      }
      if (!decoding) void drainFrames(socket);
    };

    socket.onerror = () => {
      if (!opened) startHttpFallback();
    };
    socket.onclose = ev => {
      if (lifetime.signal.aborted || ws !== socket) return;
      if (!opened) {
        startHttpFallback();
      } else if (ev.code !== 1000 && ev.code !== 4009 && ev.code !== 4011) {
        startHttpFallback();
      }
    };
  } catch {
    startHttpFallback();
  }

  return {
    detach: () => {
      lifetime.abort();
      clearTimeout(framesTimer);
      clearTimeout(inputTimer);
      if (ws) {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.close(1000);
        ws = null;
      }
      detachInput();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
    setLayout: layout => {
      sendWsJson({ type: "setLayout", layout });
    },
    sendClipboard: (text, paste) => {
      sendWsJson({ type: "clipboardSet", text, paste });
    },
    requestClipboard: () => {
      sendWsJson({ type: "clipboardGet" });
    },
    launchApp: app => {
      sendWsJson({ type: "launchApp", app });
    },
    listThemes: () => {
      sendWsJson({ type: "listThemes" });
    },
    setTheme: theme => {
      sendWsJson({ type: "setTheme", theme });
    },
    resize: (width, height) => {
      sendWsJson({ type: "resize", width, height });
    },
    releaseAll: () => {
      input.releaseAll();
    },
    sendChord: codes => sendKeyChord(input, codes),
  };
}
