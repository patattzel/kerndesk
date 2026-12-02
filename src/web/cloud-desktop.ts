import { IdbStore } from "unkernel/web";

export type Runtime = {
  mode: "browser";
  storage: "local" | "server";
  wisp?: boolean;
  omarchyAvailable?: boolean;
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
    readonly etag?: string
  ) {}

  static async open() {
    const response = await checked(
      await fetch(`${api}/session`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      })
    );
    const data = (await response.json()) as {
      token: string;
      size: number;
      etag?: string;
    };
    return new DesktopConnection(data.token, data.size, data.etag);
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
