import { readFile } from "node:fs/promises";
import { createKernel, type WorkerKernel } from "unkernel/node";

export const managedImage = "omarchy-4.5.0-3-desktop.erofs";
export const legacyImage = "omarchy-4.5.0-3.erofs";
const shellPath = new URL("../../src/guest/omarchy/desktop.sh", import.meta.url);
const readyMessage = "KernDesk Omarchy display is ready";

export class HostedDesktop {
  vm?: WorkerKernel;
  ready = false;
  error?: string;
  private stopping = false;
  private presented = false;
  private readonly started: Promise<void>;
  private readonly bootSignal = new AbortController();

  constructor(image: string, disk: string, memoryMiB: number) {
    this.started = this.boot(image, disk, memoryMiB).catch(async error => {
      if (!this.stopping) {
        this.error = error instanceof Error ? error.message : String(error);
        console.error("Hosted desktop:", this.error);
        await this.vm?.stop({ code: 1, reason: this.error });
      }
    });
  }

  private async boot(image: string, disk: string, memoryMiB: number) {
    const script = await readFile(shellPath, "utf8");
    const deadline = AbortSignal.any([this.bootSignal.signal, AbortSignal.timeout(150_000)]);
    const vm = await createKernel({
      worker: true,
      cpus: 2,
      memoryMiB,
      distro: image,
      display: { width: 1024, height: 640 },
      gpu: true,
      disks: [{ kind: "file", path: disk }],
      signal: deadline,
      log: line => console.log("Hosted Unkernel:", line),
    });
    this.vm = vm;
    if (this.stopping) return;
    void vm.exited.then(result => {
      this.ready = false;
      if (!this.stopping) this.error ??= `Guest exited (${result.reason}).`;
    });
    const check = await vm.exec("sh", ["-c", script, "kerndesk", "--install"], { signal: deadline });
    if (check.exitCode !== 0) throw new Error(check.stderr.trim() || check.stdout.trim() || "Guest preparation failed.");
    if (this.stopping) return;

    // Node provides 2D VirtIO-KMS. Mesa renders on the Cloudron CPU.
    const desktop = await vm.spawn("sh", ["-c", "export KERNDESK_HOSTED=1 LIBGL_ALWAYS_SOFTWARE=1 AQ_NO_MODIFIERS=1\n" + script], {
      pty: false,
    });
    let detail = "";
    const read = async (stream: ReadableStream<Uint8Array>, stdout: boolean) => {
      const decoder = new TextDecoder();
      let text = "";
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          detail = (detail + chunk).slice(-3000);
          text = (text + chunk).slice(-512);
          if (stdout && text.includes(readyMessage)) this.ready = true;
        }
      } finally {
        reader.releaseLock();
      }
    };
    void Promise.all([read(desktop.stdout, true), read(desktop.stderr, false), desktop.ended]).then(() => {
      this.ready = false;
      if (!this.stopping) this.error ??= detail.trim() || "The desktop launcher exited.";
    }).catch(error => {
      if (!this.stopping) this.error ??= String(error);
    });
  }

  frame() {
    const frame = this.ready ? this.vm?.frame() : null;
    if (!frame || this.presented) return frame;
    let visible = 0;
    for (let y = 16; y < frame.height; y += 32) {
      for (let x = 16; x < frame.width; x += 32) {
        const offset = (y * frame.width + x) * 4;
        if (frame.data[offset] + frame.data[offset + 1] + frame.data[offset + 2] > 20) visible++;
      }
    }
    // A cursor alone is often the first KMS frame while llvmpipe starts.
    if (visible < 20) return null;
    this.presented = true;
    return frame;
  }

  async stop(): Promise<boolean> {
    this.stopping = true;
    if (!this.vm) this.bootSignal.abort();
    await this.started;
    const vm = this.vm;
    if (!vm) return false;

    const timeout = AbortSignal.timeout(30_000);
    const poweroff = vm.exec("sudo", ["/usr/local/sbin/poweroff"], { signal: timeout }).catch(() => {});
    const expired = new Promise<null>(resolve => timeout.addEventListener("abort", () => resolve(null), { once: true }));
    const exit = await Promise.race([vm.exited, expired]);
    if (!exit) await vm.stop({ code: 1, reason: "Guest shutdown timed out." });
    await poweroff;
    return exit?.kind === "halt" && exit.code === 0;
  }

  async freeze(): Promise<() => Promise<void>> {
    const vm = this.vm;
    if (!vm) throw new Error("Wait for the hosted desktop to finish starting before taking a backup.");
    const invoke = async (flag: string) => {
      const result = await vm.exec("sudo", ["/usr/bin/fsfreeze", flag, "/data"], { signal: AbortSignal.timeout(25_000) });
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Guest disk freeze failed.");
    };
    try {
      await invoke("--freeze");
    } catch (error) {
      // A timed-out guest command can have applied the ioctl already.
      await invoke("--unfreeze").catch(() => {});
      throw error;
    }
    return () => invoke("--unfreeze");
  }
}
