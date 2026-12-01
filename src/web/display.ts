import type { Evdev, KernelHandle } from "unkernel/web";
import { domButtonToLinuxBtn, domCodeToLinuxKey } from "./desktop-keys.js";

export function attachDisplay(vm: KernelHandle, canvas: HTMLCanvasElement, onScanout: () => void): () => void {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  let animation = 0;
  const draw = () => {
    animation = requestAnimationFrame(draw);
    const gpu = vm.gl?.gpu;
    const scanout = gpu?.scanout;
    if (!scanout || !gpu) return;
    const resized = canvas.width !== scanout.width || canvas.height !== scanout.height;
    if (resized) {
      canvas.width = scanout.width;
      canvas.height = scanout.height;
    }
    if (gpu.drawFrame(ctx, resized)) onScanout();
  };
  draw();

  const detach = attachInput(canvas, vm.evdev);
  return () => {
    cancelAnimationFrame(animation);
    detach();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}

export type DesktopInput = {
  [K in "moveTo" | "tabletButton" | "tabletWheel" | "key" | "releaseAll"]: (...args: Parameters<Evdev[K]>) => void;
};

export function attachInput(canvas: HTMLCanvasElement, input?: DesktopInput) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const point = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    input?.moveTo((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
  };
  canvas.addEventListener("pointermove", point, options);
  canvas.addEventListener("pointerdown", event => {
    canvas.focus();
    if (event.isPrimary) canvas.setPointerCapture(event.pointerId);
    point(event);
    const button = domButtonToLinuxBtn(event.button);
    if (button !== null) input?.tabletButton(button, true);
  }, options);
  canvas.addEventListener("pointerup", event => {
    const button = domButtonToLinuxBtn(event.button);
    if (button !== null) input?.tabletButton(button, false);
  }, options);
  for (const type of ["blur", "lostpointercapture", "pointercancel"]) {
    canvas.addEventListener(type, () => input?.releaseAll(), options);
  }
  window.addEventListener("blur", () => input?.releaseAll(), options);
  canvas.addEventListener("contextmenu", event => event.preventDefault(), options);
  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    input?.tabletWheel(-Math.sign(event.deltaY));
  }, { ...options, passive: false });
  for (const type of ["keydown", "keyup"] as const) {
    canvas.addEventListener(type, event => {
      if (event.ctrlKey && event.code === "Escape") {
        event.preventDefault();
        const terminal = document.querySelector<HTMLButtonElement>("#terminal-toggle");
      (terminal?.hidden ? document.querySelector<HTMLButtonElement>("#stop") : terminal)?.focus();
        return;
      }
      const key = domCodeToLinuxKey(event.code);
      if (key === null) return;
      event.preventDefault();
      if (!event.repeat) input?.key(key, type === "keydown");
    }, options);
  }
  return () => {
    events.abort();
    input?.releaseAll();
  };
}
