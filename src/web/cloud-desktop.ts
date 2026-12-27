import { IdbStore } from "unkernel/web";

const maxTransfer = 2 * 1024 * 1024;
const api = "/api/vm";
const PAGE_SIZE = 4096;

async function checked(response: Response) {
  if (response.ok) return response;
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  throw new Error(payload?.error ?? `Desktop request failed (${response.status}).`);
}

export class DesktopConnection {
  private closing?: Promise<boolean>;
  private constructor(
    readonly token: string,
    readonly size: number,
    readonly etag?: string,
    readonly imageId?: string,
  ) {}

  static async open() {
    const response = await checked(
      await fetch(`${api}/session`, {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
      }),
    );
    const data = (await response.json()) as {
      token: string;
      size: number;
      etag?: string;
      imageId?: string;
    };
    return new DesktopConnection(data.token, data.size, data.etag, data.imageId);
  }

  baseImageUrl(): string {
    const prefix = this.imageId ? "/images/" + encodeURIComponent(this.imageId) : "";
    return location.origin + api + prefix + "/omarchy.erofs";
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
      }),
    );
  }

  heartbeat(onFailure: (error: unknown) => void) {
    const id = window.setInterval(() => {
      // Keep retrying short network outages within the 90-second lease.
      void this.request("/session", { signal: AbortSignal.timeout(15000) }).catch(onFailure);
    }, 20_000);
    return () => clearInterval(id);
  }

  close() {
    return (this.closing ??= this.request("/session", { method: "DELETE", keepalive: true }).then(
      async (response) => ((await response.json()) as { clean: boolean }).clean,
      (error) => {
        this.closing = undefined;
        throw error;
      },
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
 * Tracks exact block contents across a browser session and commits ONLY newly
 * modified 4 KiB blocks to Cloudron via the atomic staged sync protocol
 * (/sync/begin -> PUT /sync/:id -> /sync/:id/commit).
 */
export class CloudOverlaySyncer {
  private readonly committed = new Map<number, Uint8Array>();

  async sync(
    storeName: string,
    connection: DesktopConnection,
    opts: OverlaySyncOptions = {},
  ): Promise<OverlaySyncResult> {
    if (typeof indexedDB === "undefined") throw new Error("Browser storage unavailable.");
    const store = new IdbStore(storeName);

    try {
      const captureSnapshot = async () => store.readAll();
      const snapshot = opts.withQuiesce ? await opts.withQuiesce(captureSnapshot) : await captureSnapshot();

      // Diff snapshot against already-committed blocks in memory.
      const dirtyEntries: Array<[number, Uint8Array]> = [];
      for (const [blockIdx, data] of snapshot) {
        const previous = this.committed.get(blockIdx);
        if (!previous || previous.length !== data.length || !data.every((byte, i) => byte === previous[i])) {
          dirtyEntries.push([blockIdx, data]);
        }
      }

      if (dirtyEntries.length === 0) {
        if (opts.clearAfterSync) {
          await store.clear();
          this.committed.clear();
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
            throw new Error("A changed block falls outside the virtual disk.");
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
          // TRIM and lazy ext4 initialization produce long runs of cleared blocks.
          const zero = !new Uint32Array(payload.buffer).some(Boolean);
          const body = zero ? Uint8Array.of(0) : payload;
          await connection.request(
            `/sync/${encodeURIComponent(syncId)}?offset=${offset}&length=${payload.length}${zero ? "&zero=1" : ""}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/octet-stream" },
              body,
            },
          );
          blocksSynced += runBlocks.length;
          bytesSynced += body.length;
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

        for (const [blockIdx, data] of dirtyEntries) {
          this.committed.set(blockIdx, data);
        }
        if (opts.clearAfterSync) {
          await store.clear();
          this.committed.clear();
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
