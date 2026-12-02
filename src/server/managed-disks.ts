import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, loadKernelModule } from "unkernel/node";

const run = promisify(execFile);
export const managedImage = "omarchy-4.5.0-3-desktop.erofs";
export const legacyImage = "omarchy-4.5.0-3.erofs";
export const ownerId = /^(?:[a-f0-9]{64}|local)$/;
export const leaseLifetime = 90_000;
export const maxTransfer = 2 * 1024 * 1024;
export const maxStagedSyncBytes = 512 * 1024 * 1024;
export const diskFile = "omarchy.ext4";

export type ManagedOptions = {
  root: string;
  image: string;
};

export type StagedSync = {
  id: string;
  path: string;
  handle: FileHandle;
  extents: Array<{ diskOffset: number; stageOffset: number; length: number }>;
  stageSize: number;
};

export type Lease = {
  token: string;
  expires: number;
  size: number;
  path: string;
  directory: string;
  etag?: string;
  generation: number;
  handle?: FileHandle;
  staging?: StagedSync;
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

  private async cleanupStaging(lease: Lease) {
    const staging = lease.staging;
    if (!staging) return;
    lease.staging = undefined;
    await staging.handle.close().catch(() => {});
    await rm(staging.path, { force: true }).catch(() => {});
  }

  status(owner: string) {
    if (!ownerId.test(owner)) throw new DesktopError(403, "Invalid desktop identity.");
    const lease = this.leases.get(owner);
    const active = Boolean(lease && lease.expires > Date.now());
    return { active, mode: "browser" as const };
  }

  async start(owner: string) {
    return this.lock(owner, async () => {
      if (this.closing || this.backingUp) throw new DesktopError(503, "Desktop storage is temporarily busy.");
      const existing = this.leases.get(owner);
      if (existing) {
        if (existing.expires <= Date.now()) {
          await this.stopLease(owner, existing);
        } else {
          throw new DesktopError(409, "This account already has an open desktop.");
        }
      }
      await access(this.options.image).catch(() => {
        throw new DesktopError(503, "The Omarchy image is missing.");
      });

      const directory = join(this.options.root, "accounts", owner);
      const path = join(directory, diskFile);
      const lease: Lease = {
        token: randomBytes(32).toString("base64url"),
        expires: Infinity,
        size: 0,
        path,
        directory,
        generation: 0,
      };
      this.leases.set(owner, lease);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        // Clean up any abandoned staging files from a prior crash before opening the disk.
        const entries = await readdir(directory).catch(() => [] as string[]);
        for (const name of entries) {
          if (name.startsWith(".sync-") && name.endsWith(".stage")) {
            await rm(join(directory, name), { force: true }).catch(() => {});
          }
        }
        const info = await stat(path).catch(async error => {
          if (error.code !== "ENOENT") throw error;
          const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
          try {
            await createImageFromKwsparse(temporary, await this.dataTemplate());
            await rename(temporary, path);
          } finally {
            await rm(temporary, { force: true }).catch(() => {});
          }
          return stat(path);
        });
        if (!info.isFile() || info.size < 512 || info.size % 512) throw new Error("Invalid virtual disk image.");
        await access(path, constants.R_OK | constants.W_OK);
        lease.size = info.size;
        lease.etag = `"kd-${info.size}-${Math.trunc(info.mtimeMs)}"`;
        lease.expires = Date.now() + leaseLifetime;
        if (!this.reaper) {
          this.reaper = setInterval(() => void this.reap(), 15_000);
          this.reaper.unref();
        }
        return { token: lease.token, size: lease.size, etag: lease.etag };
      } catch (error) {
        if (this.leases.get(owner) === lease) await this.stopLease(owner, lease);
        throw error;
      }
    });
  }

  private async reap() {
    const now = Date.now();
    for (const [owner, lease] of this.leases) {
      if (lease.expires <= now) {
        await this.lock(owner, async () => {
          const current = this.leases.get(owner);
          if (current === lease && current.expires <= Date.now()) await this.stopLease(owner, current);
        }).catch(error => console.error("Desktop lease cleanup:", error));
      }
    }
  }

  async withLease<T>(owner: string, token: string | undefined, action: (lease: Lease) => Promise<T>): Promise<T> {
    return this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (!lease || !token || lease.token !== token || lease.expires <= Date.now()) {
        throw new DesktopError(409, "The desktop session expired or belongs to another device.");
      }
      lease.expires = Date.now() + leaseLifetime;
      return action(lease);
    });
  }

  async beginSync(owner: string, token: string | undefined): Promise<{ syncId: string }> {
    return this.withLease(owner, token, async lease => {
      await this.cleanupStaging(lease);
      const id = randomBytes(16).toString("base64url");
      const path = join(lease.directory, `.sync-${id}.stage`);
      const handle = await open(path, "w+", 0o600);
      lease.staging = { id, path, handle, extents: [], stageSize: 0 };
      return { syncId: id };
    });
  }

  async stageSyncChunk(
    owner: string,
    token: string | undefined,
    syncId: string,
    diskOffset: number,
    data: Buffer
  ): Promise<void> {
    return this.withLease(owner, token, async lease => {
      const staging = lease.staging;
      if (!staging || staging.id !== syncId) {
        throw new DesktopError(409, "Sync transaction is missing or expired.");
      }
      if (
        diskOffset < 0 ||
        diskOffset % 512 ||
        data.length < 512 ||
        data.length % 512 ||
        data.length > maxTransfer ||
        diskOffset + data.length > lease.size
      ) {
        throw new DesktopError(416, "Invalid staged disk transfer.");
      }
      if (staging.stageSize + data.length > maxStagedSyncBytes) {
        await this.cleanupStaging(lease);
        throw new DesktopError(413, "Sync transaction exceeds maximum staged size.");
      }
      const stageOffset = staging.stageSize;
      let done = 0;
      while (done < data.length) {
        const res = await staging.handle.write(data, done, data.length - done, stageOffset + done);
        if (!res.bytesWritten) throw new Error("Short staged sync write.");
        done += res.bytesWritten;
      }
      staging.extents.push({ diskOffset, stageOffset, length: data.length });
      staging.stageSize += data.length;
    });
  }

  async commitSync(
    owner: string,
    token: string | undefined,
    syncId: string
  ): Promise<{ extents: number; bytes: number; generation: number }> {
    return this.withLease(owner, token, async lease => {
      const staging = lease.staging;
      if (!staging || staging.id !== syncId) {
        throw new DesktopError(409, "Sync transaction is missing or expired.");
      }
      try {
        if (!lease.handle) lease.handle = await open(lease.path, "r+");
        const scratch = Buffer.allocUnsafe(Math.min(maxTransfer, Math.max(4096, ...staging.extents.map(e => e.length))));
        let committedBytes = 0;
        for (const extent of staging.extents) {
          let readDone = 0;
          while (readDone < extent.length) {
            const r = await staging.handle.read(scratch, readDone, extent.length - readDone, extent.stageOffset + readDone);
            if (!r.bytesRead) throw new Error("Short staged sync read.");
            readDone += r.bytesRead;
          }
          let writeDone = 0;
          while (writeDone < extent.length) {
            const w = await lease.handle.write(scratch, writeDone, extent.length - writeDone, extent.diskOffset + writeDone);
            if (!w.bytesWritten) throw new Error("Short disk commit write.");
            writeDone += w.bytesWritten;
          }
          committedBytes += extent.length;
        }
        if (committedBytes > 0) {
          await lease.handle.datasync();
          lease.generation += 1;
        }
        return { extents: staging.extents.length, bytes: committedBytes, generation: lease.generation };
      } finally {
        await this.cleanupStaging(lease);
      }
    });
  }

  async abortSync(owner: string, token: string | undefined, syncId: string): Promise<void> {
    return this.withLease(owner, token, async lease => {
      if (lease.staging?.id === syncId) await this.cleanupStaging(lease);
    });
  }

  private async stopLease(owner: string, lease: Lease) {
    await this.cleanupStaging(lease);
    if (lease.handle) {
      await lease.handle.datasync().catch(() => {});
      await lease.handle.close().catch(() => {});
      lease.handle = undefined;
    }
    this.leases.delete(owner);
    return true;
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
          const directory = join(pending, owner);
          await mkdir(directory, { mode: 0o700 });
          await run("cp", ["--reflink=auto", "--sparse=always", source, join(directory, diskFile)]);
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
      await rm(pending, { recursive: true, force: true }).catch(() => {});
      this.backingUp = false;
    }
  }
}
