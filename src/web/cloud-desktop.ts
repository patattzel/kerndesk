import { F_FLUSH, FlushTracker, type BlockDevice, type Evdev } from "unkernel/web";
import { attachInput, type DesktopInput } from "./display.js";

export type Runtime = { mode: "browser" | "cloudron"; storage: "local" | "server" };
const maxTransfer = 2 * 1024 * 1024;
const api = "/api/desktop";

async function checked(response: Response) {
  if (response.ok) return response;
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  throw new Error(payload?.error ?? `Cloudron desktop request failed (${response.status}).`);
}

export class DesktopConnection {
  private closing?: Promise<boolean>;
  private constructor(private readonly token: string, readonly size: number) {}

  static async open() {
    const response = await checked(await fetch(`${api}/session`, { method: "POST", signal: AbortSignal.timeout(30_000) }));
    const { token, size } = await response.json() as { token: string; size: number };
    return new DesktopConnection(token, size);
  }

  async request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set("X-KernDesk-Lease", this.token);
    return checked(await fetch(api + path, {
      ...options,
      headers,
      cache: "no-store",
      signal: AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(40_000)]),
    }));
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
    return this.closing ??= this.request("/session", { method: "DELETE" })
      .then(async response => (await response.json() as { clean: boolean }).clean);
  }
}

export class CloudDisk implements BlockDevice {
  readonly persistent = true;
  readonly flags = F_FLUSH;
  readonly size: number;
  private readonly flushes = new FlushTracker();
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly connection: DesktopConnection, private readonly onError: (error: unknown) => void) {
    this.size = connection.size;
  }

  get flushSeq() { return this.flushes.flushSeq; }

  whenFlushed(after: number) { return this.flushes.whenFlushed(after); }

  private async transfer(offset: number, views: Uint8Array[], write: boolean) {
    try {
      for (const view of views) {
        for (let start = 0; start < view.length; start += maxTransfer) {
          const bytes = view.subarray(start, start + maxTransfer);
          const response = await this.connection.request(`/disk?offset=${offset}&length=${bytes.length}`, write ? {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: Uint8Array.from(bytes),
          } : {});
          if (!write) {
            const result = new Uint8Array(await response.arrayBuffer());
            if (result.length !== bytes.length) throw new Error("Cloudron returned a short virtual disk read.");
            bytes.set(result);
          }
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

  read(offset: number, views: Uint8Array[]) { return this.enqueue(() => this.transfer(offset, views, false)); }
  write(offset: number, views: Uint8Array[]) { return this.enqueue(() => this.transfer(offset, views, true)); }
  flush() { return this.enqueue(() => this.sync()); }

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

type InputEvent = ["key" | "button", number, boolean] | ["move", number, number] | ["wheel", number] | ["release"];

export function attachHostedDisplay(connection: DesktopConnection, canvas: HTMLCanvasElement, onFrame: () => void, onError: (error: unknown) => void) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  const lifetime = new AbortController();
  let frames = 0;
  let inputs = 0;
  let posting = false;
  let queue: InputEvent[] = [];

  const report = (error: unknown) => {
    if (!lifetime.signal.aborted) onError(error);
  };

  async function flushInput() {
    inputs = 0;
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
      if (queue.length && !lifetime.signal.aborted) inputs = window.setTimeout(() => void flushInput(), 16);
    }
  }

  function queueInput(event: InputEvent) {
    if (lifetime.signal.aborted) return;
    if (event[0] === "move" && queue.at(-1)?.[0] === "move") queue[queue.length - 1] = event;
    else queue.push(event);
    if (queue.length > 96) queue = [["release"], event];
    if (!inputs && !posting) inputs = window.setTimeout(() => void flushInput(), 16);
  }

  const input: DesktopInput = {
    key: (...args: Parameters<Evdev["key"]>) => queueInput(["key", ...args]),
    tabletButton: (...args: Parameters<Evdev["tabletButton"]>) => queueInput(["button", ...args]),
    moveTo: (x, y) => queueInput(["move", Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))]),
    tabletWheel: delta => { if (delta) queueInput(["wheel", Math.sign(delta)]); },
    releaseAll: () => queueInput(["release"]),
  };
  const detachInput = attachInput(canvas, input);

  async function draw() {
    try {
      const response = await connection.request("/frame", { signal: lifetime.signal });
      if (response.status !== 204) {
        const width = Number(response.headers.get("X-KernDesk-Width"));
        const height = Number(response.headers.get("X-KernDesk-Height"));
        const pixels = new Uint8ClampedArray(await response.arrayBuffer());
        if (width < 1 || height < 1 || pixels.length !== width * height * 4) throw new Error("Invalid Cloudron desktop frame.");
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        ctx!.putImageData(new ImageData(pixels, width, height), 0, 0);
        onFrame();
      }
      if (!lifetime.signal.aborted) frames = window.setTimeout(() => void draw(), 100);
    } catch (error) {
      report(error);
    }
  }

  void draw();
  return () => {
    lifetime.abort();
    clearTimeout(frames);
    clearTimeout(inputs);
    detachInput();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}
