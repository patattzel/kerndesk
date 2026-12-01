import express, { Router, type Request, type Response } from "express";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { deflate } from "node:zlib";
import type { Evdev } from "unkernel/node";
import type { Session } from "./auth.js";
import { DesktopError, ManagedDisks, maxTransfer, type Lease } from "./managed-disks.js";

const compress = promisify(deflate);
const inputButtons = new Set([272, 273, 274, 275, 276]);
const maxUploadBytes = 25 * 1024 * 1024;
const syncIdRe = /^[A-Za-z0-9_-]{8,64}$/;

function transfer(req: Request, size: number) {
  const number = (value: unknown) => (typeof value === "string" && /^\d{1,10}$/.test(value) ? Number(value) : -1);
  const offset = number(req.query.offset);
  const length = number(req.query.length);
  if (offset < 0 || offset % 512 || length < 512 || length % 512 || length > maxTransfer || offset + length > size) {
    throw new DesktopError(416, "Invalid virtual disk transfer.");
  }
  return { offset, length };
}

function applyInput(input: Evdev, body: unknown) {
  if (!Array.isArray(body) || body.length > 96) throw new DesktopError(400, "Invalid input batch.");
  const commands: (() => void)[] = [];
  const fraction = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 1;
  for (const entry of body) {
    if (!Array.isArray(entry)) throw new DesktopError(400, "Invalid input event.");
    const [kind, a, b] = entry;
    if (kind === "move" && fraction(a) && fraction(b)) commands.push(() => input.moveTo(a, b));
    else if (kind === "key" && Number.isInteger(a) && a >= 1 && a <= 255 && typeof b === "boolean") {
      commands.push(() => input.key(a, b));
    } else if (kind === "button" && inputButtons.has(a) && typeof b === "boolean") {
      commands.push(() => input.tabletButton(a, b));
    } else if (kind === "wheel" && (a === -1 || a === 1)) {
      commands.push(() => input.tabletWheel(a));
    } else if (kind === "release" && entry.length === 1) {
      commands.push(() => input.releaseAll());
    } else {
      throw new DesktopError(400, "Invalid input event.");
    }
  }
  for (const command of commands) command();
}

async function ensureHandle(lease: Lease) {
  if (!lease.handle) lease.handle = await open(lease.path, "r+");
  return lease.handle;
}

export function desktopRoutes(
  disks: ManagedDisks,
  readSession: (req: Request) => Promise<Session | null>,
  origin?: string,
  refreshSession?: (req: Request, res: Response) => Promise<void>
) {
  const router = Router();
  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const account = await readSession(req);
    if (!account) return res.sendStatus(401);
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.headers.origin !== (origin ?? `${req.protocol}://${req.headers.host}`)
    ) {
      return res.sendStatus(403);
    }
    res.locals.account = account.storageId;
    return next();
  });
  const token = (req: Request) => req.get("X-KernDesk-Lease");

  router.get("/status", (_req, res) => {
    res.json(disks.status(res.locals.account));
  });

  router.post("/session", express.json({ limit: "4kb" }), async (req, res) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const reconnect = body.reconnect === true;
    const width = typeof body.width === "number" && Number.isFinite(body.width) ? Math.max(640, Math.min(1920, Math.round(body.width / 2) * 2)) : undefined;
    const height = typeof body.height === "number" && Number.isFinite(body.height) ? Math.max(480, Math.min(1200, Math.round(body.height / 2) * 2)) : undefined;
    await refreshSession?.(req, res);
    res.status(201).json(await disks.start(res.locals.account, { reconnect, width, height }));
  });

  router.get("/session", async (req, res) => {
    await refreshSession?.(req, res);
    res.json(
      await disks.withLease(res.locals.account, token(req), async lease => ({
        ready: lease.hosted?.ready ?? true,
        error: lease.hosted?.error,
        bootMs: lease.hosted?.bootMs,
      }))
    );
  });

  router.delete("/session", async (req, res) => {
    res.json({ clean: await disks.stop(res.locals.account, token(req)) });
  });

  if (disks.options.mode === "browser") {
    const maxHttpRange = 4 * 1024 * 1024;
    router.get("/disk-image", async (req, res) => {
      const rangeHeader = req.get("range");
      const leaseToken = token(req) ?? (typeof req.query.lease === "string" ? req.query.lease : undefined);
      const result = await disks.withLease(res.locals.account, leaseToken, async lease => {
        if (lease.hosted) {
          throw new DesktopError(409, "Virtual disk image access is only available in browser mode.");
        }
        if (!rangeHeader) {
          throw new DesktopError(416, "Range header is required for virtual disk image access.");
        }
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          throw new DesktopError(416, "Invalid byte range.");
        }
        const start = Number(match[1]);
        const requestedEnd = match[2] ? Number(match[2]) : Math.min(lease.size - 1, start + maxHttpRange - 1);
        const end = Math.min(requestedEnd, lease.size - 1);
        const length = end - start + 1;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start >= lease.size ||
          end < start ||
          length > maxHttpRange
        ) {
          res.set("Content-Range", `bytes */${lease.size}`);
          throw new DesktopError(416, "Requested byte range is out of bounds.");
        }
        const file = await ensureHandle(lease);
        const bytes = Buffer.alloc(length);
        let done = 0;
        while (done < length) {
          const read = await file.read(bytes, done, length - done, start + done);
          if (!read.bytesRead) throw new Error("Short virtual disk read.");
          done += read.bytesRead;
        }
        return { bytes, start, end, size: lease.size, etag: lease.etag ?? `"kd-${lease.size}"` };
      });
      res
        .status(206)
        .set({
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${result.start}-${result.end}/${result.size}`,
          "Content-Length": String(result.bytes.length),
          ETag: result.etag,
          "Cache-Control": "private, no-cache",
        })
        .type("application/octet-stream")
        .send(result.bytes);
    });
    router.post("/sync/begin", async (req, res) => {
      res.status(201).json(await disks.beginSync(res.locals.account, token(req)));
    });
    router.put(
      "/sync/:syncId",
      express.raw({ type: "application/octet-stream", limit: maxTransfer, inflate: false }),
      async (req, res) => {
        const syncId = String(req.params.syncId ?? "");
        if (!syncIdRe.test(syncId)) throw new DesktopError(400, "Invalid sync transaction.");
        if (!Buffer.isBuffer(req.body)) throw new DesktopError(400, "Invalid virtual disk data.");
        const rawOffset = typeof req.query.offset === "string" && /^\d{1,10}$/.test(req.query.offset)
          ? Number(req.query.offset)
          : -1;
        const rawLength = typeof req.query.length === "string" && /^\d{1,10}$/.test(req.query.length)
          ? Number(req.query.length)
          : -1;
        if (rawLength !== req.body.length) throw new DesktopError(400, "Invalid virtual disk data.");
        await disks.stageSyncChunk(res.locals.account, token(req), syncId, rawOffset, req.body);
        res.sendStatus(204);
      }
    );
    router.post("/sync/:syncId/commit", async (req, res) => {
      const syncId = String(req.params.syncId ?? "");
      if (!syncIdRe.test(syncId)) throw new DesktopError(400, "Invalid sync transaction.");
      res.json(await disks.commitSync(res.locals.account, token(req), syncId));
    });
    router.delete("/sync/:syncId", async (req, res) => {
      const syncId = String(req.params.syncId ?? "");
      if (!syncIdRe.test(syncId)) throw new DesktopError(400, "Invalid sync transaction.");
      await disks.abortSync(res.locals.account, token(req), syncId);
      res.sendStatus(204);
    });
    router.get("/disk", async (req, res) => {
      const payload = await disks.withLease(res.locals.account, token(req), async lease => {
        const { offset, length } = transfer(req, lease.size);
        const file = await ensureHandle(lease);
        const bytes = Buffer.alloc(length);
        let done = 0;
        while (done < length) {
          const result = await file.read(bytes, done, length - done, offset + done);
          if (!result.bytesRead) throw new Error("Short virtual disk read.");
          done += result.bytesRead;
        }
        return bytes;
      });
      res.type("application/octet-stream").send(payload);
    });
    router.put("/disk", express.raw({ type: "application/octet-stream", limit: maxTransfer, inflate: false }), async (req, res) => {
      await disks.withLease(res.locals.account, token(req), async lease => {
        const { offset, length } = transfer(req, lease.size);
        if (!Buffer.isBuffer(req.body) || req.body.length !== length) throw new DesktopError(400, "Invalid virtual disk data.");
        const file = await ensureHandle(lease);
        let done = 0;
        while (done < length) {
          const result = await file.write(req.body, done, length - done, offset + done);
          if (!result.bytesWritten) throw new Error("Short virtual disk write.");
          done += result.bytesWritten;
        }
      });
      res.sendStatus(204);
    });
    router.post("/flush", async (req, res) => {
      await disks.withLease(res.locals.account, token(req), async lease => {
        const file = await ensureHandle(lease);
        await file.datasync();
      });
      res.sendStatus(204);
    });
  } else {
    router.get("/frame", async (req, res) => {
      const frame = await disks.withLease(res.locals.account, token(req), async lease => {
        if (lease.hosted?.error) throw new DesktopError(503, lease.hosted.error);
        return lease.hosted?.frame();
      });
      if (!frame) return res.sendStatus(204);
      const rgba = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      return res
        .set({
          "Content-Encoding": "deflate",
          "X-KernDesk-Width": String(frame.width),
          "X-KernDesk-Height": String(frame.height),
        })
        .type("application/octet-stream")
        .send(await compress(rgba, { level: 1 }));
    });
    router.post("/input", express.json({ limit: "16kb" }), async (req, res) => {
      await disks.withLease(res.locals.account, token(req), async lease => {
        const input = lease.hosted?.vm?.evdev;
        if (!lease.hosted?.ready || !input) throw new DesktopError(409, "The hosted desktop is starting.");
        applyInput(input, req.body);
      });
      res.sendStatus(204);
    });
    router.post(
      "/upload",
      express.raw({ type: "application/octet-stream", limit: maxUploadBytes, inflate: false }),
      async (req, res) => {
        if (!Buffer.isBuffer(req.body)) throw new DesktopError(400, "Invalid upload payload.");
        const rawName = decodeURIComponent(req.get("X-KernDesk-Filename") ?? "upload.bin");
        const path = await disks.withLease(res.locals.account, token(req), async lease => {
          if (!lease.hosted?.ready) throw new DesktopError(409, "The hosted desktop is starting.");
          return lease.hosted.uploadFile(rawName, req.body);
        });
        res.status(201).json({ path });
      }
    );
  }

  return router;
}
