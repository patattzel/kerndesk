import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, loadKernelModule } from "unkernel/node";
import { HostedDesktop } from "./desktop-runtime.js";

const run = promisify(execFile);
export const ownerId = /^(?:[a-f0-9]{64}|local)$/;
export const leaseLifetime = 90_000;
export const maxTransfer = 2 * 1024 * 1024;
export const diskFile = "omarchy.ext4";

export type ExecutionMode = "browser" | "cloudron";
export type ManagedOptions = {
  root: string;
  image: string;
  mode: ExecutionMode;
  memoryMiB: number;
  hostSlots: number;
};

type Lease = {
  token: string;
  expires: number;
  size: number;
  path: string;
  hosted?: HostedDesktop;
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
    return this.template ??= loadKernelModule(bundledKernelUrl, { what: "kernel", readFile }).then(module => {
      const template = bundledBoot(module).datadisk;
      if (!template) throw new Error("Unkernel data disk template is missing.");
      return template;
    });
  }

  async start(owner: string) {
    return this.lock(owner, async () => {
      if (this.closing || this.backingUp) throw new DesktopError(503, "Desktop storage is temporarily busy.");
      if (this.leases.has(owner)) throw new DesktopError(409, "This account already has an open desktop.");
      await access(this.options.image).catch(() => { throw new DesktopError(503, "The Omarchy image is missing."); });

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
        if (!await access(path, constants.F_OK).then(() => true, () => false)) {
          const pending = join(directory, `seed-${lease.token}.ext4`);
          try {
            await createImageFromKwsparse(pending, await this.dataTemplate());
            await rename(pending, path);
            const folder = await open(directory);
            try { await folder.sync(); } finally { await folder.close(); }
          } finally {
            await rm(pending, { force: true });
          }
        }
        lease.size = (await stat(path)).size;
        lease.expires = Date.now() + leaseLifetime;
        if (this.options.mode === "cloudron") {
          lease.hosted = new HostedDesktop(this.options.image, path, this.options.memoryMiB);
        }
        this.reaper ??= setInterval(() => void this.reap(), 20_000).unref();
        return { token: lease.token, size: lease.size };
      } catch (error) {
        this.leases.delete(owner);
        throw error;
      }
    });
  }

  private reap() {
    return Promise.allSettled([...this.leases].filter(([, lease]) => lease.expires <= Date.now())
      .map(([owner, lease]) => this.lock(owner, async () => {
        if (this.leases.get(owner) !== lease || lease.expires > Date.now()) return;
        await this.stopLease(owner, lease);
      })));
  }

  async withLease<T>(owner: string, token: string | undefined, action: (lease: Lease) => Promise<T>): Promise<T> {
    return this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (!lease || lease.token !== token || lease.expires <= Date.now()) {
        throw new DesktopError(409, "The desktop session expired or belongs to another device.");
      }
      lease.expires = Date.now() + leaseLifetime;
      return action(lease);
    });
  }

  private async stopLease(owner: string, lease: Lease) {
    const clean = lease.hosted ? await lease.hosted.stop() : true;
    this.leases.delete(owner);
    return clean;
  }

  stop(owner: string, token: string | undefined) {
    return this.withLease(owner, token, lease => this.stopLease(owner, lease));
  }

  async close() {
    this.closing = true;
    clearInterval(this.reaper);
    await Promise.allSettled([...this.leases.keys()].map(owner => this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (lease) await this.stopLease(owner, lease);
    })));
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
          if (!await access(source).then(() => true, error => {
            if (error.code === "ENOENT") return false;
            throw error;
          })) return;
          const hosted = this.leases.get(owner)?.hosted;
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
      await rename(destination, previous).catch(error => { if (error.code !== "ENOENT") throw error; });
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
