import { F_FLUSH, FlushTracker, IdbStore, type BlockDevice } from "unkernel/web";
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
  | "wallpaper";

const maxTransfer = 2 * 1024 * 1024;
const api = "/api/desktop";
const PAGE_SIZE = 4096;
const MAX_CACHE_PAGES = 8192; // 32 MiB coherent LRU page cache for CloudDisk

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

  diskImageUrl(): string {
    return `${location.origin}${api}/disk-image`;
  }

  async request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set("X-KernDesk-Lease", this.token);
    return checked(
      await fetch(api + path, {
        ...options,
        headers,
        cache: "no-store",
        signal: AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(40_000)]),
      })
    );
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

/**
 * Coherent 32 MiB 4 KiB-page LRU read/write-through cache over Cloudron's
 * exclusive lease block API. Turns hot ext4 superblock, journal, inode, and
 * directory reads into instant in-RAM hits while keeping writes ordered and durable.
 */
export class CloudDisk implements BlockDevice {
  readonly persistent = true;
  readonly flags = F_FLUSH;
  readonly size: number;
  cacheHits = 0;
  cacheMisses = 0;
  private readonly flushes = new FlushTracker();
  private readonly cache = new Map<number, Uint8Array>();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly connection: DesktopConnection, private readonly onError: (error: unknown) => void) {
    this.size = connection.size;
  }

  get flushSeq() {
    return this.flushes.flushSeq;
  }

  whenFlushed(after: number) {
    return this.flushes.whenFlushed(after);
  }

  private cacheGet(pageIndex: number): Uint8Array | undefined {
    const hit = this.cache.get(pageIndex);
    if (!hit) return undefined;
    // Refresh LRU order
    this.cache.delete(pageIndex);
    this.cache.set(pageIndex, hit);
    return hit;
  }

  private cachePut(pageIndex: number, data: Uint8Array) {
    if (this.cache.has(pageIndex)) {
      this.cache.delete(pageIndex);
    } else if (this.cache.size >= MAX_CACHE_PAGES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(pageIndex, data);
  }

  private async fetchRange(offset: number, length: number): Promise<Uint8Array> {
    const response = await this.connection.request(`/disk?offset=${offset}&length=${length}`);
    const result = new Uint8Array(await response.arrayBuffer());
    if (result.length !== length) throw new Error("Cloudron returned a short virtual disk read.");
    return result;
  }

  private async readCached(offset: number, target: Uint8Array): Promise<void> {
    const firstPage = Math.floor(offset / PAGE_SIZE);
    const lastPage = Math.floor((offset + target.length - 1) / PAGE_SIZE);

    // Coalesce contiguous missing 4 KiB pages into minimal HTTP range fetches
    let page = firstPage;
    while (page <= lastPage) {
      if (this.cacheGet(page)) {
        this.cacheHits += 1;
        page += 1;
        continue;
      }
      const runStart = page;
      const maxPagesPerFetch = Math.floor(maxTransfer / PAGE_SIZE);
      while (page <= lastPage && !this.cache.has(page) && page - runStart < maxPagesPerFetch) {
        page += 1;
      }
      const runCount = page - runStart;
      this.cacheMisses += runCount;
      const fetchOffset = runStart * PAGE_SIZE;
      const fetchLen = Math.min(runCount * PAGE_SIZE, this.size - fetchOffset);
      const fetched = await this.fetchRange(fetchOffset, fetchLen);
      for (let i = 0; i < runCount; i++) {
        const start = i * PAGE_SIZE;
        const end = Math.min(start + PAGE_SIZE, fetched.length);
        if (end - start === PAGE_SIZE) {
          this.cachePut(runStart + i, fetched.slice(start, end));
        }
      }
    }

    // Assemble requested slice from coherent pages
    let pos = 0;
    let curOffset = offset;
    while (pos < target.length) {
      const pIdx = Math.floor(curOffset / PAGE_SIZE);
      const pOff = curOffset % PAGE_SIZE;
      const take = Math.min(target.length - pos, PAGE_SIZE - pOff);
      const cached = this.cache.get(pIdx);
      if (cached) {
        target.set(cached.subarray(pOff, pOff + take), pos);
      } else {
        // Tail unaligned edge case
        const direct = await this.fetchRange(curOffset, take);
        target.set(direct, pos);
      }
      pos += take;
      curOffset += take;
    }
  }

  private updateCacheOnWrite(offset: number, bytes: Uint8Array) {
    let pos = 0;
    let curOffset = offset;
    while (pos < bytes.length) {
      const pIdx = Math.floor(curOffset / PAGE_SIZE);
      const pOff = curOffset % PAGE_SIZE;
      const take = Math.min(bytes.length - pos, PAGE_SIZE - pOff);
      if (pOff === 0 && take === PAGE_SIZE) {
        this.cachePut(pIdx, bytes.slice(pos, pos + PAGE_SIZE));
      } else {
        const existing = this.cacheGet(pIdx);
        if (existing) {
          existing.set(bytes.subarray(pos, pos + take), pOff);
        }
      }
      pos += take;
      curOffset += take;
    }
  }

  private async transfer(offset: number, views: Uint8Array[], write: boolean) {
    try {
      for (const view of views) {
        if (!write) {
          await this.readCached(offset, view);
          offset += view.length;
          continue;
        }
        for (let start = 0; start < view.length; start += maxTransfer) {
          const bytes = view.subarray(start, start + maxTransfer);
          await this.connection.request(`/disk?offset=${offset}&length=${bytes.length}`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: Uint8Array.from(bytes),
          });
          this.updateCacheOnWrite(offset, bytes);
          offset += bytes.length;
        }
      }
    } catch (error) {
      this.onError(error);
      throw error;
    }
  }

  private enqueue(action: () => Promise<void>) {
    const result = this.pending.catch(() => {}).then(action);
    this.pending = result;
    return result;
  }

  read(offset: number, views: Uint8Array[]) {
    return this.enqueue(() => this.transfer(offset, views, false));
  }
  write(offset: number, views: Uint8Array[]) {
    return this.enqueue(() => this.transfer(offset, views, true));
  }
  flush() {
    return this.enqueue(() => this.sync());
  }

  private async sync() {
    const seq = this.flushes.begin();
    try {
      await this.connection.request("/flush", { method: "POST" });
      this.flushes.done(seq);
    } catch (error) {
      this.onError(error);
      throw error;
    }
  }
}

export interface OverlaySyncResult {
  blocksSynced: number;
  bytesSynced: number;
}

/**
 * Flush only the dirty 4 KiB blocks written into Unkernel's worker-mode HttpDisk
 * IndexedDB overlay back to Cloudron's authoritative omarchy.ext4, coalescing
 * contiguous blocks into up to 2 MiB PUT requests followed by fsync.
 */
export async function syncCloudOverlay(
  storeName: string,
  connection: DesktopConnection,
  opts: { clearAfterSync?: boolean } = {}
): Promise<OverlaySyncResult> {
  if (typeof indexedDB === "undefined") return { blocksSynced: 0, bytesSynced: 0 };
  const store = new IdbStore(storeName);
  let blocksSynced = 0;
  let bytesSynced = 0;
  const maxBlocksPerChunk = Math.floor(maxTransfer / PAGE_SIZE);

  try {
    let cursor = 0;
    let runStart = -1;
    let runBlocks: Uint8Array[] = [];

    const flushRun = async () => {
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
      await connection.request(`/disk?offset=${offset}&length=${payload.length}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
      });
      blocksSynced += runBlocks.length;
      bytesSynced += payload.length;
      runStart = -1;
      runBlocks = [];
    };

    for (;;) {
      const batch = await store.range(cursor, 512);
      if (batch.length === 0) break;
      for (const [blockIdx, data] of batch) {
        if (
          runStart >= 0 &&
          (blockIdx !== runStart + runBlocks.length || runBlocks.length >= maxBlocksPerChunk)
        ) {
          await flushRun();
        }
        if (runStart < 0) runStart = blockIdx;
        runBlocks.push(data);
        cursor = blockIdx + 1;
      }
    }
    await flushRun();

    if (blocksSynced > 0) {
      await connection.request("/flush", { method: "POST" });
    }
    if (opts.clearAfterSync) {
      await store.clear();
    }
    return { blocksSynced, bytesSynced };
  } finally {
    await store.close();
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
  let queue: InputEvent[] = [];
  let frameCount = 0;
  let lastFpsAt = performance.now();
  let lastMoveSent = 0;

  const report = (error: unknown) => {
    if (!lifetime.signal.aborted) cb.onError(error);
  };

  const drawPixels = (width: number, height: number, pixels: Uint8ClampedArray, transport: "ws" | "http") => {
    if (width < 1 || height < 1 || pixels.length !== width * height * 4) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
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

  // Primary transport: WebSocket binary deflate-raw delta stream + JSON input/control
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

      if (!(ev.data instanceof ArrayBuffer) || decoding) return;
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 5 || buf[0] !== 0x01) return;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const width = dv.getUint16(1, true);
      const height = dv.getUint16(3, true);
      const compressed = buf.subarray(5);
      decoding = true;
      void inflateRaw(compressed)
        .then(raw => {
          if (!lifetime.signal.aborted && ws === socket) {
            drawPixels(width, height, new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength), "ws");
          }
        })
        .catch(() => {})
        .finally(() => {
          decoding = false;
        });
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
