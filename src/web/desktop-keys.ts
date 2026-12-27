// Adapted from Kernbox (patattzel/kernbox @ 5f04c14), copyright (c) 2026 Kernbox Contributors. MIT.

export const BTN_LEFT = 0x110;
export const BTN_RIGHT = 0x111;
export const BTN_MIDDLE = 0x112;
export const ABS_MAX = 32767;

const DOM_TO_LINUX: Record<string, number> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  MetaLeft: 125,
  MetaRight: 126,
  ContextMenu: 127,
};

export function domCodeToLinuxKey(code: string): number | null {
  return DOM_TO_LINUX[code] ?? null;
}

export function domButtonToLinuxBtn(button: number): number | null {
  if (button === 0) return BTN_LEFT;
  if (button === 1) return BTN_MIDDLE;
  if (button === 2) return BTN_RIGHT;
  return null;
}

export type DesktopKeyboardLayout = "ch" | "ch-fr" | "de" | "us" | "fr" | "gb";

export const DESKTOP_KEYBOARD_LAYOUTS: ReadonlyArray<{
  id: DesktopKeyboardLayout;
  label: string;
  hyprLayout: string;
  hyprVariant: string;
  xkbArgs: readonly string[];
}> = [
  { id: "us", label: "US", hyprLayout: "us", hyprVariant: "", xkbArgs: ["us"] },
  { id: "ch", label: "CH (DE)", hyprLayout: "ch", hyprVariant: "", xkbArgs: ["ch"] },
  { id: "ch-fr", label: "CH (FR)", hyprLayout: "ch", hyprVariant: "fr", xkbArgs: ["ch", "fr"] },
  { id: "de", label: "DE", hyprLayout: "de", hyprVariant: "", xkbArgs: ["de"] },
  { id: "fr", label: "FR", hyprLayout: "fr", hyprVariant: "", xkbArgs: ["fr"] },
  { id: "gb", label: "UK", hyprLayout: "gb", hyprVariant: "", xkbArgs: ["gb"] },
];

export function isValidKeyboardLayout(v: string | null | undefined): v is DesktopKeyboardLayout {
  return DESKTOP_KEYBOARD_LAYOUTS.some(l => l.id === v);
}

export function layoutSpec(layout: DesktopKeyboardLayout) {
  return DESKTOP_KEYBOARD_LAYOUTS.find(l => l.id === layout) ?? DESKTOP_KEYBOARD_LAYOUTS[0];
}

export async function detectKeyboardLayout(): Promise<DesktopKeyboardLayout> {
  try {
    const saved = localStorage.getItem("kerndesk:kbdLayout");
    if (isValidKeyboardLayout(saved)) return saved;
  } catch {
    // ignore storage restrictions
  }

  const langList = [...(navigator.languages || []), navigator.language || ""].map(l => l.toLowerCase());
  const localeGuess = (): DesktopKeyboardLayout => {
    for (const lang of langList) {
      if (lang === "de-ch" || lang.startsWith("gsw")) return "ch";
      if (lang === "fr-ch") return "ch-fr";
      if (lang.startsWith("de")) return "de";
      if (lang.startsWith("fr")) return "fr";
      if (lang === "en-gb") return "gb";
    }
    return "us";
  };

  try {
    const nav = navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<Map<string, string>> } };
    if (nav.keyboard?.getLayoutMap) {
      const map = await nav.keyboard.getLayoutMap();
      const keyZ = map.get("KeyZ");
      const keyQ = map.get("KeyQ");
      const minus = map.get("Minus");
      const bracketLeft = map.get("BracketLeft");
      if (keyZ === "y") {
        if (minus === "'" || bracketLeft === "è") {
          return langList.some(l => l.startsWith("fr")) ? "ch-fr" : "ch";
        }
        if (minus === "ß") return "de";
        const loc = localeGuess();
        return loc === "ch" || loc === "ch-fr" ? loc : "de";
      }
      if (keyQ === "a") return "fr";
      if (map.get("Digit3") === "£" || localeGuess() === "gb") return "gb";
      return "us";
    }
  } catch {
    // Safari / Firefox / headless fallback
  }

  return localeGuess();
}
