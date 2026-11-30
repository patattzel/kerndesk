import type { NextFunction, Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// One Debian archive. Guest apt still validates signed Release files and package hashes.
export function mirrorUrl(path: string): URL | null {
  let parts: string[];
  try {
    parts = path.split("/").map(part => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (parts[0] !== "" || !["dists", "pool"].includes(parts[1]) ||
      parts.slice(2).length === 0 ||
      parts.slice(2).some(part => part === "." || part === ".." || !/^[a-zA-Z0-9_.~+-]+$/.test(part))) {
    return null;
  }
  return new URL("/debian" + parts.join("/"), "https://deb.debian.org");
}

export async function mirror(req: Request, res: Response, next: NextFunction): Promise<void> {
  const target = mirrorUrl(req.path);
  if (!target) {
    res.sendStatus(404);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.sendStatus(405);
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const upstream = await fetch(target, {
      method: req.method,
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
    });
    res.status(upstream.status);
    for (const name of ["content-type", "last-modified", "etag"]) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.setHeader("Cache-Control", target.pathname.startsWith("/debian/pool/") ? "private, max-age=86400" : "no-store");
    if (upstream.body) await pipeline(Readable.from(upstream.body), res);
    else res.end();
  } catch (error) {
    if (controller.signal.aborted) return;
    if (res.headersSent) next(error);
    else res.sendStatus(502);
  }
}
