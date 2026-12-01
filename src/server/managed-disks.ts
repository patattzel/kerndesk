import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, loadKernelModule } from "unkernel/node";
import { HostedDesktop } from "./desktop-runtime.js";
import type { SafeWispServer } from "./safe-wisp.js";

const run = promisify(execFile);
export const ownerId = /^(?:[a-f0-9]{64}|local)$/;
export const leaseLifetime = 90_000;
export const defaultHostedIdleMs = 10 * 60_000;
export const maxTransfer = 2 * 1024 * 1024;
export const diskFile = "omarchy.ext4";

export type ExecutionMode = "browser" | "cloudron";
export type ManagedOptions = {
  root: string;
  image: string;
  mode: ExecutionMode;
  memoryMiB: number;
  hostSlots: number;
  cpus?: number;
  hostedIdleMs?: number;
  wisp?: SafeWispServer;
};

export type Lease = {
  token: string;
  expires: number;
  size: number;
  path: string;
  etag?: string;
  handle?: FileHandle;
  hosted?: HostedDesktop;
};

export type StartSessionOptions = {
  reconnect?: boolean;
  width?: number;
  height?: number;
};

export class DesktopError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class ManagedDisks {
  private readonly leases = new Map<string, Lease>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private template?: Promise<Uint8Array>;
  private reaper?: NodeJS.Timeout;
  private backingUp = false;
  private closing = false;

  constructor(readonly options: ManagedOptions) {}

  private leaseTtl(): number {
    return this.options.mode === "cloudron"
      ? (this.options.hostedIdleMs ?? defaultHostedIdleMs)
      : leaseLifetime;
  }

  private async lock<T>(owner: string, action: () => Promise<T>): Promise<T> {
    if (!ownerId.test(owner)) throw new DesktopError(403, "Invalid desktop identity.");
    const result = (this.tails.get(owner) ?? Promise.resolve()).catch(() => {}).then(action);
    this.tails.set(owner, result);
    try {
      return await result;
    } finally {
      if (this.tails.get(owner) === result) this.tails.delete(owner);
    }
  }

  private dataTemplate() {
    return (this.template ??= loadKernelModule(bundledKernelUrl, { what: "kernel", readFile }).then(module => {
      const template = bundledBoot(module).datadisk;
      if (!template) throw new Error("Unkernel data disk template is missing.");
      return template;
    }));
  }

  status(owner: string) {
    if (!ownerId.test(owner)) throw new DesktopError(403, "Invalid desktop identity.");
    const lease = this.leases.get(owner);
    const active = Boolean(lease && lease.expires > Date.now());
    const hosted = active ? lease?.hosted : undefined;
    return {
      active,
      mode: this.options.mode,
      ready: hosted ? hosted.ready : active,
      error: hosted?.error,
      bootMs: hosted?.bootMs,
      startedAt: hosted?.startedAt,
      canReconnect: Boolean(active && this.options.mode === "cloudron" && hosted && !hosted.error),
    };
  }

  async start(owner: string, opts: StartSessionOptions = {}) {
    return this.lock(owner, async () => {
      if (this.closing || this.backingUp) throw new DesktopError(503, "Desktop storage is temporarily busy.");
      const existing = this.leases.get(owner);
      if (existing) {
        if (existing.expires <= Date.now()) {
          await this.stopLease(owner, existing);
        } else if (opts.reconnect && this.options.mode === "cloudron" && existing.hosted && !existing.hosted.error) {
          // Warm reconnect: rotate lease token so any stale tab is fenced off, keep live VM running.
          existing.token = randomBytes(32).toString("base64url");
          existing.expires = Date.now() + this.leaseTtl();
          return {
            token: existing.token,
            size: existing.size,
            reconnected: true,
            ready: existing.hosted.ready,
            bootMs: existing.hosted.bootMs,
          };
        } else {
          throw new DesktopError(409, "This account already has an open desktop.");
        }
      }
      await access(this.options.image).catch(() => {
        throw new DesktopError(503, "The Omarchy image is missing.");
      });

      // Reserve capacity before doing asynchronous disk work for this owner.
      if (this.options.mode === "cloudron" && this.leases.size >= this.options.hostSlots) {
        throw new DesktopError(429, "Cloudron desktop capacity is full.");
      }
      const directory = join(this.options.root, "accounts", owner);
      const path = join(directory, diskFile);
      const lease: Lease = { token: randomBytes(32).toString("base64url"), expires: Infinity, size: 0, path };
      this.leases.set(owner, lease);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (!(await access(path, constants.F_OK).then(() => true, () => false))) {
          const pending = join(directory, `seed-${lease.token}.ext4`);
          try {
            await createImageFromKwsparse(pending, await this.dataTemplate());
            await rename(pending, path);
            const folder = await open(directory);
            try {
              await folder.sync();
            } finally {
              await folder.close();
            }
          } finally {
            await rm(pending, { force: true });
          }
        }
        const info = await stat(path);
        lease.size = info.size;
        lease.etag = `"kd-${info.size}-${Math.floor(info.mtimeMs)}"`;
        lease.expires = Date.now() + this.leaseTtl();
        if (this.options.mode === "cloudron") {
          lease.hosted = new HostedDesktop({
            image: this.options.image,
            disk: path,
            memoryMiB: this.options.memoryMiB,
            cpus: this.options.cpus,
            width: opts.width,
            height: opts.height,
            wisp: this.options.wisp,
          });
        } else {
          // Keep one persistent file descriptor open for the lease to avoid per-block open/close overhead.
          lease.handle = await open(path, "r+");
        }
        this.reaper ??= setInterval(() => void this.reap(), 20_000).unref();
        return { token: lease.token, size: lease.size, etag: lease.etag, reconnected: false, ready: false };
      } catch (error) {
        await lease.handle?.close().catch(() => {});
        this.leases.delete(owner);
        throw error;
      }
    });
  }

  private reap() {
    return Promise.allSettled(
      [...this.leases]
        .filter(([, lease]) => lease.expires <= Date.now())
        .map(([owner, lease]) =>
          this.lock(owner, async () => {
            if (this.leases.get(owner) !== lease || lease.expires > Date.now()) return;
            await this.stopLease(owner, lease);
          })
        )
    );
  }

  async withLease<T>(owner: string, token: string | undefined, action: (lease: Lease) => Promise<T>): Promise<T> {
    return this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (!lease || lease.token !== token || lease.expires <= Date.now()) {
        throw new DesktopError(409, "The desktop session expired or belongs to another device.");
      }
      lease.expires = Date.now() + this.leaseTtl();
      return action(lease);
    });
  }

  async withActiveBrowserLease<T>(owner: string, token: string | undefined, action: (lease: Lease) => Promise<T>): Promise<T> {
    return this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (!lease || lease.hosted || lease.expires <= Date.now() || (token && lease.token !== token)) {
        throw new DesktopError(409, "The desktop session expired or belongs to another device.");
      }
      lease.expires = Date.now() + this.leaseTtl();
      return action(lease);
    });
  }

  /** Fast non-locking peek for WebSocket streaming loops; validates token and refreshes expiry. */
  peekHosted(owner: string, token: string | undefined): HostedDesktop | null {
    if (!ownerId.test(owner) || !token) return null;
    const lease = this.leases.get(owner);
    if (!lease || lease.token !== token || lease.expires <= Date.now() || !lease.hosted) return null;
    lease.expires = Date.now() + this.leaseTtl();
    return lease.hosted;
  }

  private async stopLease(owner: string, lease: Lease) {
    const clean = lease.hosted ? await lease.hosted.stop() : true;
    if (lease.handle) {
      await lease.handle.datasync().catch(() => {});
      await lease.handle.close().catch(() => {});
      lease.handle = undefined;
    }
    this.leases.delete(owner);
    return clean;
  }

  stop(owner: string, token: string | undefined) {
    return this.withLease(owner, token, lease => this.stopLease(owner, lease));
  }

  async close() {
    this.closing = true;
    clearInterval(this.reaper);
    await Promise.allSettled(
      [...this.leases.keys()].map(owner =>
        this.lock(owner, async () => {
          const lease = this.leases.get(owner);
          if (lease) await this.stopLease(owner, lease);
        })
      )
    );
  }

  async backup(destination: string) {
    if (this.backingUp || this.closing) throw new Error("Desktop storage is busy.");
    this.backingUp = true;
    const pending = destination + ".pending";
    try {
      await rm(pending, { recursive: true, force: true });
      await mkdir(pending, { recursive: true, mode: 0o700 });
      const accounts = await readdir(join(this.options.root, "accounts")).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const owner of accounts.filter(name => ownerId.test(name))) {
        await this.lock(owner, async () => {
          const source = join(this.options.root, "accounts", owner, diskFile);
          if (
            !(await access(source).then(
              () => true,
              error => {
                if (error.code === "ENOENT") return false;
                throw error;
              }
            ))
          ) {
            return;
          }
          const activeLease = this.leases.get(owner);
          if (activeLease?.handle) await activeLease.handle.datasync();
          const hosted = activeLease?.hosted;
          const thaw = hosted && !hosted.error ? await hosted.freeze() : undefined;
          try {
            const directory = join(pending, owner);
            await mkdir(directory, { mode: 0o700 });
            await run("cp", ["--reflink=auto", "--sparse=always", source, join(directory, diskFile)]);
          } finally {
            await thaw?.();
          }
        });
      }
      const previous = destination + ".previous";
      await rm(previous, { recursive: true, force: true });
      await rename(destination, previous).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      try {
        await rename(pending, destination);
      } catch (error) {
        await rename(previous, destination).catch(() => {});
        throw error;
      }
      await rm(previous, { recursive: true, force: true });
    } finally {
      this.backingUp = false;
      await rm(pending, { recursive: true, force: true });
    }
  }
}
