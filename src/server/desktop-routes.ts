import express, { Router, type Request, type Response } from "express";
import { existsSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import type { Session } from "./auth.js";
import { DesktopError, ManagedDisks, maxTransfer, type Lease } from "./managed-disks.js";

const syncIdRe = /^[A-Za-z0-9_-]{8,64}$/;
const maxHttpRange = 4 * 1024 * 1024;

async function ensureHandle(lease: Lease) {
  if (!lease.handle) lease.handle = await open(lease.path, "r+");
  return lease.handle;
}

export function desktopRoutes(
  disks: ManagedDisks,
  readSession: (req: Request) => Promise<Session | null>,
  origin?: string,
  refreshSession?: (req: Request, res: Response) => Promise<void>,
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
    res.json({ ...disks.status(res.locals.account), available: existsSync(disks.options.image) });
  });

  // The read-only base has a digest baked into the container. Development
  // images without one must never reuse blocks from an earlier build.
  const sidecar = disks.options.image + ".sha256";
  const imageId = existsSync(sidecar) ? readFileSync(sidecar, "utf8").trim() : undefined;
  if (imageId && !/^[a-f0-9]{64}$/.test(imageId)) throw new Error("Invalid guest image digest");
  router.get("/images/:digest/omarchy.erofs", (req, res) => {
    if (!imageId || req.params.digest !== imageId) return res.sendStatus(404);
    res.set("ETag", '"' + imageId + '"')
      .set("Cache-Control", "private, max-age=31536000, immutable, no-transform")
      .sendFile(disks.options.image);
  });
  router.get("/omarchy.erofs", (_req, res) => {
    if (!existsSync(disks.options.image)) throw new DesktopError(503, "Omarchy is unavailable.");
    res.set("Cache-Control", "private, no-cache").sendFile(disks.options.image);
  });

  router.post("/session", async (req, res) => {
    await refreshSession?.(req, res);
    res.status(201).json({ ...(await disks.start(res.locals.account)), imageId });
  });

  router.get("/session", async (req, res) => {
    await refreshSession?.(req, res);
    res.json(await disks.withLease(res.locals.account, token(req), async () => ({ ready: true })));
  });

  router.delete("/session", async (req, res) => {
    res.json({ clean: await disks.stop(res.locals.account, token(req)) });
  });

  router.get("/disk-image", async (req, res) => {
    const rangeHeader = req.get("range");
    const leaseToken = token(req) ?? (typeof req.query.lease === "string" ? req.query.lease : undefined);
    const result = await disks.withLease(res.locals.account, leaseToken, async (lease) => {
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
        "Cache-Control": "private, no-store",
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
      const rawOffset =
        typeof req.query.offset === "string" && /^\d{1,10}$/.test(req.query.offset)
          ? Number(req.query.offset)
          : -1;
      const rawLength =
        typeof req.query.length === "string" && /^\d{1,10}$/.test(req.query.length)
          ? Number(req.query.length)
          : -1;
      const zero = req.query.zero === "1";
      if (
        zero
          ? rawLength < 512 || rawLength > maxTransfer || req.body.length !== 1 || req.body[0] !== 0
          : rawLength !== req.body.length
      ) {
        throw new DesktopError(400, "Invalid virtual disk data.");
      }
      await disks.stageSyncChunk(
        res.locals.account,
        token(req),
        syncId,
        rawOffset,
        req.body,
        zero ? rawLength : undefined,
      );
      res.sendStatus(204);
    },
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

  router.use(((error, _req, res, next) => {
    if (error instanceof DesktopError) return res.status(error.status).json({ error: error.message });
    next(error);
  }) satisfies express.ErrorRequestHandler);
  return router;
}
