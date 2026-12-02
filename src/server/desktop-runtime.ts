import { readFile } from "node:fs/promises";
import { createKernel, type WorkerKernel } from "unkernel/node";
import type { SafeWispServer } from "./safe-wisp.js";

export const managedImage = "omarchy-4.5.0-3-desktop.erofs";
export const legacyImage = "omarchy-4.5.0-3.erofs";
const shellPath = new URL("../../src/guest/omarchy/desktop.sh", import.meta.url);
const readyMessage = "KernDesk Omarchy display is ready";

export type KeyboardLayoutId = "ch" | "ch-fr" | "de" | "us" | "fr" | "gb";

const HYPR_LAYOUTS: Record<KeyboardLayoutId, { layout: string; variant: string }> = {
  ch: { layout: "ch", variant: "" },
  "ch-fr": { layout: "ch", variant: "fr" },
  de: { layout: "de", variant: "" },
  us: { layout: "us", variant: "" },
  fr: { layout: "fr", variant: "" },
  gb: { layout: "gb", variant: "" },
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

const APP_COMMANDS: Record<OmarchyAppAction, string> = {
  launcher: "pkill -x fuzzel 2>/dev/null || fuzzel",
  terminal: "foot --app-id=kerndesk-terminal",
  files: "kerndesk-launch-files",
  browser: "kerndesk-launch-browser",
  editor: "foot --app-id=kerndesk-nvim nvim",
  monitor: "foot --app-id=kerndesk-btop btop",
  office: "kerndesk-launch-office",
  wallpaper: "kerndesk-cycle-wallpaper",
  close: "hyprctl -i 0 dispatch killactive",
};

export function isValidKeyboardLayout(value: unknown): value is KeyboardLayoutId {
  return typeof value === "string" && value in HYPR_LAYOUTS;
}

export function isValidAppAction(value: unknown): value is OmarchyAppAction {
  return typeof value === "string" && value in APP_COMMANDS;
}

const THEME_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function sanitizeUploadFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "").trim().slice(0, 128);
  return cleaned || `upload-${Date.now()}.bin`;
}

export interface HostedDesktopOptions {
  image: string;
  disk: string;
  memoryMiB: number;
  cpus?: number;
  width?: number;
  height?: number;
  wisp?: SafeWispServer;
}

export class HostedDesktop {
  vm?: WorkerKernel;
  ready = false;
  error?: string;
  readonly startedAt = Date.now();
  bootMs?: number;
  private stopping = false;
  private presented = false;
  private readonly started: Promise<void>;
  private readonly bootSignal = new AbortController();

  constructor(options: HostedDesktopOptions) {
    this.started = this.boot(options).catch(async error => {
      if (!this.stopping) {
        this.error = error instanceof Error ? error.message : String(error);
        console.error("Hosted desktop:", this.error);
        await this.vm?.stop({ code: 1, reason: this.error });
      }
    });
  }

  private async boot(options: HostedDesktopOptions) {
    const script = await readFile(shellPath, "utf8");
    const width = options.width ?? 1024;
    const height = options.height ?? 640;
    const vm = await createKernel({
      worker: true,
      cpus: options.cpus ?? 2,
      memoryMiB: options.memoryMiB,
      distro: options.image,
      display: { width, height },
      gpu: true,
      disks: [{ kind: "file", path: options.disk }],
      net: options.wisp?.started
        ? {
            kind: "net",
            backend: { kind: "wisp", servers: options.wisp.url, headers: options.wisp.headers },
            hostLoopback: false,
          }
        : undefined,
      signal: this.bootSignal.signal,
      log: line => console.log("Hosted Unkernel:", line),
    });
    this.vm = vm;
    if (this.stopping) return;
    void vm.exited.then(result => {
      this.ready = false;
      if (!this.stopping) this.error ??= `Guest exited (${result.reason}).`;
    });

    // Fast path: desktop.sh verifies overlay mount & starts Hyprland directly in one spawn.
    const desktop = await vm.spawn(
      "sh",
      ["-c", "export KERNDESK_HOSTED=1 LIBGL_ALWAYS_SOFTWARE=1 AQ_NO_MODIFIERS=1\n" + script],
      { pty: false }
    );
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
          if (stdout && text.includes(readyMessage) && !this.ready) {
            this.ready = true;
            this.bootMs = Date.now() - this.startedAt;
          }
        }
      } finally {
        reader.releaseLock();
      }
    };
    void Promise.all([read(desktop.stdout, true), read(desktop.stderr, false), desktop.ended])
      .then(() => {
        this.ready = false;
        if (!this.stopping) this.error ??= detail.trim() || "The desktop launcher exited.";
      })
      .catch(error => {
        if (!this.stopping) this.error ??= String(error);
      });
  }

  private async waylandExec(command: string, input?: string, timeoutMs = 10_000) {
    const vm = this.vm;
    if (!vm || !this.ready) throw new Error("Hosted desktop is not ready.");
    const wrapper = [
      'export XDG_RUNTIME_DIR="/run/user/$(id -u)"',
      'export WAYLAND_DISPLAY="$(cat "$XDG_RUNTIME_DIR/kerndesk-wayland-display" 2>/dev/null || echo wayland-1)"',
      'export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/kerndesk-bus"',
      'export OMARCHY_PATH=/usr/share/omarchy',
      'for s in "$XDG_RUNTIME_DIR"/hypr/*/.socket.sock; do [ -S "$s" ] && { d="${s%/*}"; export HYPRLAND_INSTANCE_SIGNATURE="${d##*/}"; break; }; done',
      command,
    ].join("\n");
    return vm.exec("sh", ["-c", wrapper], {
      signal: AbortSignal.timeout(timeoutMs),
      ...(input !== undefined ? { input } : {}),
    });
  }

  async setKeyboardLayout(layout: KeyboardLayoutId): Promise<boolean> {
    const spec = HYPR_LAYOUTS[layout];
    if (!spec) return false;
    const lua = `hl.config({ input = { kb_layout = "${spec.layout}", kb_variant = "${spec.variant}" } })`;
    const fallback = `hyprctl -i 0 keyword input:kb_layout ${spec.layout} && hyprctl -i 0 keyword input:kb_variant '${spec.variant}'`;
    const res = await this.waylandExec(`hyprctl -i 0 eval '${lua}' >/dev/null 2>&1 || (${fallback})`);
    return res.exitCode === 0;
  }

  async setClipboard(text: string, paste: boolean): Promise<boolean> {
    const safe = text.slice(0, 256 * 1024);
    const res = await this.waylandExec("wl-copy >/dev/null 2>&1", safe);
    if (res.exitCode !== 0) return false;
    if (paste && this.vm?.evdev) {
      const ev = this.vm.evdev;
      ev.releaseAll();
      await new Promise(r => setTimeout(r, 35));
      // Ctrl+Shift+V works in Foot, Neovim, Chromium, and Wayland apps
      ev.key(29, true); // KEY_LEFTCTRL
      ev.key(42, true); // KEY_LEFTSHIFT
      await new Promise(r => setTimeout(r, 20));
      ev.key(47, true); // KEY_V
      await new Promise(r => setTimeout(r, 25));
      ev.key(47, false);
      await new Promise(r => setTimeout(r, 15));
      ev.key(42, false);
      ev.key(29, false);
    }
    return true;
  }

  async getClipboard(): Promise<string> {
    const res = await this.waylandExec("wl-paste --no-newline 2>/dev/null || wl-paste --primary --no-newline 2>/dev/null || true");
    return res.stdout;
  }

  async launchApp(action: OmarchyAppAction): Promise<boolean> {
    if (action === "close") {
      const res = await this.waylandExec(
        `hyprctl -i 0 dispatch killactive >/dev/null 2>&1 || hyprctl -i 0 eval 'hl.dispatch("killactive", "")' >/dev/null 2>&1`
      );
      return res.exitCode === 0;
    }
    const cmd = APP_COMMANDS[action];
    if (!cmd) return false;
    const escaped = cmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const res = await this.waylandExec(
      `hyprctl -i 0 eval 'hl.dispatch("exec", "${escaped}")' >/dev/null 2>&1 || (setsid -f sh -c '${cmd}' </dev/null >/dev/null 2>&1)`
    );
    return res.exitCode === 0;
  }

  async listThemes(): Promise<{ current: string; themes: string[] }> {
    const res = await this.waylandExec(
      'cur=$(cat "$HOME/.local/state/omarchy/current/theme.name" 2>/dev/null || echo tokyo-night); printf "%s\\n" "$cur"; ls -1 /usr/share/omarchy/themes 2>/dev/null | sort'
    );
    const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const current = lines[0] || "tokyo-night";
    const themes = lines.slice(1).filter(t => THEME_NAME_RE.test(t));
    return { current, themes };
  }

  async setTheme(theme: string): Promise<boolean> {
    if (!THEME_NAME_RE.test(theme)) return false;
    const res = await this.waylandExec(`kerndesk-set-theme "${theme}"`, undefined, 25_000);
    return res.exitCode === 0;
  }

  async uploadFile(rawName: string, data: Uint8Array): Promise<string> {
    const vm = this.vm;
    if (!vm || !this.ready) throw new Error("Hosted desktop is not ready.");
    const safeName = sanitizeUploadFilename(rawName);
    const res = await vm.exec(
      "sh",
      [
        "-c",
        'mkdir -p "$HOME/Downloads" && target="$HOME/Downloads/$1" && cat > "$target" && printf "%s" "$target"',
        "kerndesk-upload",
        safeName,
      ],
      { input: data, signal: AbortSignal.timeout(30_000) }
    );
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || "Failed to write uploaded file.");
    return res.stdout.trim() || `~/Downloads/${safeName}`;
  }

  resizeDisplay(width: number, height: number): { width: number; height: number } | null {
    if (!this.vm || !this.ready) return null;
    const w = Math.max(640, Math.min(1920, Math.round(width / 2) * 2));
    const h = Math.max(480, Math.min(1200, Math.round(height / 2) * 2));
    this.vm.updateDisplaySize({ width: w, height: h });
    return { width: w, height: h };
  }

  stats() {
    if (!this.vm) return null;
    try {
      const st = this.vm.stats();
      return {
        uptimeMs: Math.round(st.uptimeMs),
        bootMs: this.bootMs,
        memoryMiB: this.vm.memoryMiB,
        cpus: st.cpus,
        netRxBytes: st.net?.rx ?? 0,
        netTxBytes: st.net?.tx ?? 0,
        diskReads: st.block?.reads ?? 0,
        diskWrites: st.block?.writes ?? 0,
      };
    } catch {
      return null;
    }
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
