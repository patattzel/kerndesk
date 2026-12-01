import type { Evdev, KernelHandle } from "unkernel/web";
import { domButtonToLinuxBtn, domCodeToLinuxKey } from "./desktop-keys.js";

export interface DisplayCallbacks {
  onScanout: () => void;
  onMetrics?: (metrics: { fps: number; width: number; height: number }) => void;
  onPaste?: (text: string) => void;
  onCopyShortcut?: () => void;
}

export function attachDisplay(vm: KernelHandle, canvas: HTMLCanvasElement, callbacks: DisplayCallbacks | (() => void)): () => void {
  const cb: DisplayCallbacks = typeof callbacks === "function" ? { onScanout: callbacks } : callbacks;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  let animation = 0;
  let frameCount = 0;
  let lastFpsAt = performance.now();
  let lastW = canvas.width;
  let lastH = canvas.height;

  const tickFps = (w: number, h: number) => {
    frameCount += 1;
    const now = performance.now();
    if (now - lastFpsAt >= 1000 || w !== lastW || h !== lastH) {
      const elapsed = Math.max(1, now - lastFpsAt);
      const fps = Math.round((frameCount * 1000) / elapsed);
      frameCount = 0;
      lastFpsAt = now;
      lastW = w;
      lastH = h;
      cb.onMetrics?.({ fps, width: w, height: h });
    }
  };

  const draw = () => {
    animation = requestAnimationFrame(draw);
    const gpu = vm.gl?.gpu;
    const scanout = gpu?.scanout;
    if (scanout && gpu) {
      const resized = canvas.width !== scanout.width || canvas.height !== scanout.height;
      if (resized) {
        canvas.width = scanout.width;
        canvas.height = scanout.height;
      }
      if (gpu.drawFrame(ctx, resized)) {
        cb.onScanout();
        tickFps(scanout.width, scanout.height);
      }
      return;
    }
    // Fallback to framebuffer scanout if a client draws to /dev/fb0
    const fb = vm.frame();
    if (fb && fb.width > 0 && fb.height > 0) {
      if (canvas.width !== fb.width) canvas.width = fb.width;
      if (canvas.height !== fb.height) canvas.height = fb.height;
      ctx.putImageData(new ImageData(fb.data as Uint8ClampedArray<ArrayBuffer>, fb.width, fb.height), 0, 0);
      cb.onScanout();
      tickFps(fb.width, fb.height);
    }
  };
  draw();

  const detach = attachInput(canvas, vm.evdev, {
    onPaste: cb.onPaste,
    onCopyShortcut: cb.onCopyShortcut,
  });
  return () => {
    cancelAnimationFrame(animation);
    detach();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}

export type DesktopInput = {
  [K in "moveTo" | "tabletButton" | "tabletWheel" | "key" | "releaseAll"]: (...args: Parameters<Evdev[K]>) => void;
};

export interface InputCallbacks {
  onPaste?: (text: string) => void;
  onCopyShortcut?: () => void;
  onInteract?: () => void;
}

export function attachInput(canvas: HTMLCanvasElement, input?: DesktopInput, cb: InputCallbacks = {}) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  const point = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    input?.moveTo(
      Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    );
  };

  canvas.addEventListener("pointermove", point, options);
  canvas.addEventListener(
    "pointerdown",
    event => {
      canvas.focus();
      cb.onInteract?.();
      if (event.isPrimary) {
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch {
          // ignore
        }
      }
      point(event);
      const button = domButtonToLinuxBtn(event.button);
      if (button !== null) input?.tabletButton(button, true);
    },
    options
  );
  canvas.addEventListener(
    "pointerup",
    event => {
      try {
        if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
      const button = domButtonToLinuxBtn(event.button);
      if (button !== null) input?.tabletButton(button, false);
    },
    options
  );

  for (const type of ["blur", "pointercancel"]) {
    canvas.addEventListener(type, () => input?.releaseAll(), options);
  }
  window.addEventListener("blur", () => input?.releaseAll(), options);
  canvas.addEventListener("contextmenu", event => event.preventDefault(), options);
  canvas.addEventListener(
    "wheel",
    event => {
      event.preventDefault();
      input?.tabletWheel(-Math.sign(event.deltaY));
    },
    { ...options, passive: false }
  );

  // Native paste event (works across Safari/Chrome/Firefox without clipboard permission prompts)
  window.addEventListener(
    "paste",
    event => {
      if (document.activeElement !== canvas || !cb.onPaste) return;
      const text = event.clipboardData?.getData("text/plain") || "";
      if (!text) return;
      event.preventDefault();
      event.stopPropagation();
      input?.releaseAll();
      cb.onPaste(text);
    },
    options
  );

  for (const type of ["keydown", "keyup"] as const) {
    canvas.addEventListener(
      type,
      event => {
        if (type === "keydown") cb.onInteract?.();
        if (event.ctrlKey && event.code === "Escape") {
          event.preventDefault();
          input?.releaseAll();
          const terminal = document.querySelector<HTMLButtonElement>("#terminal-toggle");
          (terminal && !terminal.hidden ? terminal : document.querySelector<HTMLButtonElement>("#stop"))?.focus();
          return;
        }
        // On macOS, let Cmd+V trigger the native paste event cleanly instead of getting stuck
        if (isMac && event.metaKey && !event.ctrlKey && !event.altKey) {
          if (event.code === "KeyV") {
            if (type === "keydown") input?.releaseAll();
            return;
          }
          if (event.code === "KeyC" && cb.onCopyShortcut) {
            event.preventDefault();
            if (type === "keydown" && !event.repeat) {
              input?.releaseAll();
              cb.onCopyShortcut();
            }
            return;
          }
        }
        const key = domCodeToLinuxKey(event.code);
        if (key === null) return;
        event.preventDefault();
        if (!event.repeat) input?.key(key, type === "keydown");
      },
      options
    );
  }

  return () => {
    events.abort();
    input?.releaseAll();
  };
}
