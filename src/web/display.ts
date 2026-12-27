import type { Evdev, KernelHandle } from "unkernel/web";
import { domButtonToLinuxBtn, domCodeToLinuxKey } from "./desktop-keys.js";

export type SuperAliasMode = "ctrl-alt" | "alt-left" | "native";

export const LINUX_KEY = {
  ESC: 1,
  DIGIT_1: 2,
  DIGIT_2: 3,
  DIGIT_3: 4,
  DIGIT_4: 5,
  DIGIT_5: 6,
  TAB: 15,
  Q: 16,
  W: 17,
  E: 18,
  R: 19,
  T: 20,
  ENTER: 28,
  LEFTCTRL: 29,
  F: 33,
  LEFTSHIFT: 42,
  V: 47,
  B: 48,
  N: 49,
  LEFTALT: 56,
  SPACE: 57,
  LEFTMETA: 125,
} as const;

const MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
]);

const FULLSCREEN_LOCK_KEYS = [
  "MetaLeft",
  "MetaRight",
  "ControlLeft",
  "AltLeft",
  "AltRight",
  "Tab",
  "Escape",
  "Space",
  "Enter",
  "KeyW",
  "KeyT",
  "KeyN",
  "KeyR",
  "KeyF",
  "KeyV",
  "KeyB",
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
];

type NavigatorKeyboardLock = {
  lock?: (keys?: string[]) => Promise<void>;
  unlock?: () => void;
};

export async function lockFullscreenKeys(): Promise<boolean> {
  const keyboard = (navigator as unknown as { keyboard?: NavigatorKeyboardLock }).keyboard;
  if (!keyboard?.lock) return false;
  try {
    await keyboard.lock(FULLSCREEN_LOCK_KEYS);
    return true;
  } catch {
    return false;
  }
}

export function unlockFullscreenKeys(): void {
  const keyboard = (navigator as unknown as { keyboard?: NavigatorKeyboardLock }).keyboard;
  try {
    keyboard?.unlock?.();
  } catch {
    // ignore
  }
}

export async function sendKeyChord(input: DesktopInput | undefined, codes: readonly number[]): Promise<void> {
  if (!input || codes.length === 0) return;
  const modifiers = codes.slice(0, -1);
  const mainKey = codes[codes.length - 1];
  for (const mod of modifiers) input.key(mod, true);
  if (modifiers.length) await new Promise(resolve => window.setTimeout(resolve, 35));
  input.key(mainKey, true);
  await new Promise(resolve => window.setTimeout(resolve, 45));
  input.key(mainKey, false);
  if (modifiers.length) {
    await new Promise(resolve => window.setTimeout(resolve, 25));
    for (let i = modifiers.length - 1; i >= 0; i--) input.key(modifiers[i], false);
  }
}

export interface DisplayCallbacks {
  onScanout: () => void;
  onMetrics?: (metrics: { fps: number; width: number; height: number }) => void;
  onPaste?: (text: string) => void;
  onCopyShortcut?: () => void;
  getSuperAlias?: () => SuperAliasMode;
  getStickySuper?: () => boolean;
  onStickySuperConsumed?: () => void;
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
    getSuperAlias: cb.getSuperAlias,
    getStickySuper: cb.getStickySuper,
    onStickySuperConsumed: cb.onStickySuperConsumed,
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
  getSuperAlias?: () => SuperAliasMode;
  getStickySuper?: () => boolean;
  onStickySuperConsumed?: () => void;
}

export function attachInput(canvas: HTMLCanvasElement, input?: DesktopInput, cb: InputCallbacks = {}) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  // Coalesce high-frequency pointermove events (120–240 Hz mice/trackpads) to 1 per rAF frame
  // so VirtIO-GPU software cursors do not queue redundant compositor redraws.
  let pendingMove: [number, number] | null = null;
  let moveRaf = 0;

  const flushMove = () => {
    if (moveRaf) {
      cancelAnimationFrame(moveRaf);
      moveRaf = 0;
    }
    if (pendingMove) {
      const [x, y] = pendingMove;
      pendingMove = null;
      input?.moveTo(x, y);
    }
  };

  const computeCoords = (event: PointerEvent): [number, number] | null => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [
      Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    ];
  };

  const scheduleMove = (event: PointerEvent) => {
    const coords = computeCoords(event);
    if (!coords) return;
    pendingMove = coords;
    if (!moveRaf) {
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        if (pendingMove) {
          const [x, y] = pendingMove;
          pendingMove = null;
          input?.moveTo(x, y);
        }
      });
    }
  };

  canvas.addEventListener("pointermove", scheduleMove, options);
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
      const coords = computeCoords(event);
      if (coords) pendingMove = coords;
      flushMove();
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
      flushMove();
      const button = domButtonToLinuxBtn(event.button);
      if (button !== null) input?.tabletButton(button, false);
    },
    options
  );

  let heldLeftCtrl = false;
  let heldLeftAlt = false;
  let syntheticSuperDown = false;
  const superChordKeys = new Set<number>();

  const releaseAllKeys = () => {
    heldLeftCtrl = false;
    heldLeftAlt = false;
    syntheticSuperDown = false;
    superChordKeys.clear();
    input?.releaseAll();
  };

  for (const type of ["blur", "pointercancel"]) {
    canvas.addEventListener(type, releaseAllKeys, options);
  }
  window.addEventListener("blur", releaseAllKeys, options);
  canvas.addEventListener("contextmenu", event => event.preventDefault(), options);
  canvas.addEventListener(
    "wheel",
    event => {
      event.preventDefault();
      flushMove();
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
      releaseAllKeys();
      cb.onPaste(text);
    },
    options
  );

  for (const type of ["keydown", "keyup"] as const) {
    canvas.addEventListener(
      type,
      event => {
        const isDown = type === "keydown";
        if (isDown) cb.onInteract?.();

        if (event.ctrlKey && event.code === "Escape") {
          event.preventDefault();
          releaseAllKeys();
          document.getElementById("details")?.focus();
          return;
        }

        if (!isMac && event.ctrlKey && event.shiftKey && !event.altKey && event.code === "KeyV" && cb.onPaste) {
          if (isDown) releaseAllKeys();
          return;
        }
        // On macOS, let Cmd+V trigger the native paste event cleanly instead of getting stuck
        if (isMac && event.metaKey && !event.ctrlKey && !event.altKey) {
          if (event.code === "KeyV") {
            if (isDown) releaseAllKeys();
            return;
          }
          if (event.code === "KeyC" && cb.onCopyShortcut) {
            event.preventDefault();
            if (isDown && !event.repeat) {
              releaseAllKeys();
              cb.onCopyShortcut();
            }
            return;
          }
        }

        const alias = cb.getSuperAlias?.() ?? "ctrl-alt";

        // Option 1: Left Alt -> Super (AltRight / AltGr preserved for CH/DE/FR symbols!)
        if (alias === "alt-left" && event.code === "AltLeft") {
          event.preventDefault();
          if (!event.repeat) input?.key(LINUX_KEY.LEFTMETA, isDown);
          return;
        }

        // Track ControlLeft & AltLeft independently of AltRight (AltGr) for Ctrl+Alt -> Super chords.
        if (event.code === "ControlLeft") heldLeftCtrl = isDown;
        if (event.code === "AltLeft") heldLeftAlt = isDown;

        if (!isDown && syntheticSuperDown && (event.code === "ControlLeft" || event.code === "AltLeft")) {
          if (superChordKeys.size === 0) {
            syntheticSuperDown = false;
            input?.key(LINUX_KEY.LEFTMETA, false);
          }
        }

        const key = domCodeToLinuxKey(event.code);
        if (key === null) return;
        event.preventDefault();
        if (event.repeat) return;

        // Option 2: CtrlLeft + AltLeft + <key> -> Super + <key> (never collides with AltGr or host OS!)
        // Option 3: One-shot Sticky Super button armed -> wraps next non-modifier key with Super.
        const isModifier = MODIFIER_CODES.has(event.code);
        const ctrlAltSuper = alias === "ctrl-alt" && heldLeftCtrl && heldLeftAlt && !isModifier;
        const stickySuper = Boolean(cb.getStickySuper?.()) && !isModifier;

        if (isDown && (ctrlAltSuper || stickySuper)) {
          if (ctrlAltSuper) {
            input?.key(LINUX_KEY.LEFTCTRL, false);
            input?.key(LINUX_KEY.LEFTALT, false);
          }
          if (!syntheticSuperDown) {
            syntheticSuperDown = true;
            input?.key(LINUX_KEY.LEFTMETA, true);
          }
          superChordKeys.add(key);
          input?.key(key, true);
          if (stickySuper) cb.onStickySuperConsumed?.();
          return;
        }

        if (!isDown && superChordKeys.has(key)) {
          superChordKeys.delete(key);
          input?.key(key, false);
          if (superChordKeys.size === 0 && syntheticSuperDown) {
            syntheticSuperDown = false;
            input?.key(LINUX_KEY.LEFTMETA, false);
          }
          return;
        }

        input?.key(key, isDown);
      },
      options
    );
  }

  return () => {
    if (moveRaf) cancelAnimationFrame(moveRaf);
    events.abort();
    releaseAllKeys();
  };
}
