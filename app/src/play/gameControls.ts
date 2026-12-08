import type { GameControlBinding } from "../../../src/runtime/engine.ts";
import { AGI_KEY } from "../../../src/runtime/keys.ts";

/** PC key words used by the browser's AGI input adapter. */
export const FUNCTION_KEYS: Record<string, number> = Object.fromEntries(
  Array.from({ length: 10 }, (_, i) => [`F${i + 1}`, AGI_KEY.F1 + (i << 8)]),
);
/** IBM PC letter scan codes, shared with the phone's modifier key panel. */
const ALT_LETTER_SCANS: Record<string, number> = {
  A: 30,
  B: 48,
  C: 46,
  D: 32,
  E: 18,
  F: 33,
  G: 34,
  H: 35,
  I: 23,
  J: 36,
  K: 37,
  L: 38,
  M: 50,
  N: 49,
  O: 24,
  P: 25,
  Q: 16,
  R: 19,
  S: 31,
  T: 20,
  U: 22,
  V: 47,
  W: 17,
  X: 45,
  Y: 21,
  Z: 44,
};
const KEY_NAMES: Record<number, string> = {
  [AGI_KEY.BACKSPACE]: "Backspace",
  [AGI_KEY.TAB]: "Tab",
  [AGI_KEY.ENTER]: "Enter",
  [AGI_KEY.ESCAPE]: "Esc",
  [AGI_KEY.SPACE]: "Space",
  0x2000: "Alt+D",
  0x2c00: "Alt+Z",
  0x4600: "Scroll Lock",
  [AGI_KEY.HOME]: "Home",
  [AGI_KEY.UP]: "↑",
  [AGI_KEY.PAGE_UP]: "Page Up",
  [AGI_KEY.LEFT]: "←",
  [AGI_KEY.RIGHT]: "→",
  [AGI_KEY.END]: "End",
  [AGI_KEY.DOWN]: "↓",
  [AGI_KEY.PAGE_DOWN]: "Page Down",
  [AGI_KEY.INSERT]: "Insert",
  [AGI_KEY.DELETE]: "Delete",
};

export type PhysicalArrowKey = "ArrowUp" | "ArrowRight" | "ArrowDown" | "ArrowLeft";

export const ARROW_DIRECTIONS: Record<PhysicalArrowKey, number> = {
  ArrowUp: 1,
  ArrowRight: 3,
  ArrowDown: 5,
  ArrowLeft: 7,
};

const MOVEMENT_KEYS: Record<string, number> = {
  ...ARROW_DIRECTIONS,
  PageUp: 2,
  PageDown: 4,
  End: 6,
  Home: 8,
};

const NUMPAD_MOVEMENT_CODES: Record<string, number> = {
  Numpad8: 1,
  Numpad9: 2,
  Numpad6: 3,
  Numpad3: 4,
  Numpad2: 5,
  Numpad1: 6,
  Numpad4: 7,
  Numpad7: 8,
};

const NUMPAD_MOVEMENT_DIGITS: Record<string, number> = {
  "8": 1,
  "9": 2,
  "6": 3,
  "3": 4,
  "2": 5,
  "1": 6,
  "4": 7,
  "7": 8,
};

export interface MovementKeyInput {
  readonly key: string;
  readonly code: string;
  readonly location: number;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
}

type ClassifiedMovementKey =
  | { readonly kind: "arrow"; readonly arrow: PhysicalArrowKey; readonly direction: number }
  | { readonly kind: "direct"; readonly id: string; readonly direction: number };

export function isPhysicalArrowKey(value: string): value is PhysicalArrowKey {
  return Object.hasOwn(ARROW_DIRECTIONS, value);
}

/**
 * Classify an unmodified movement keydown into either a physical arrow key
 * (eligible for optional arrow chording) or a direct numpad/navigation key.
 */
export function classifyMovementKey(event: MovementKeyInput): ClassifiedMovementKey | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing)
    return undefined;
  const keypadDirection = NUMPAD_MOVEMENT_CODES[event.code];
  if (keypadDirection !== undefined) {
    return { kind: "direct", id: event.code, direction: keypadDirection };
  }
  if (event.location === 3) {
    if (!event.code || event.code === "Unidentified") {
      const fallbackDir = NUMPAD_MOVEMENT_DIGITS[event.key] ?? MOVEMENT_KEYS[event.key];
      if (fallbackDir !== undefined) {
        return { kind: "direct", id: `Numpad:${fallbackDir}`, direction: fallbackDir };
      }
      return undefined;
    }
    const navDir = MOVEMENT_KEYS[event.key];
    if (navDir !== undefined) {
      return { kind: "direct", id: event.code, direction: navDir };
    }
    return undefined;
  }
  if (isPhysicalArrowKey(event.code)) {
    return { kind: "arrow", arrow: event.code, direction: ARROW_DIRECTIONS[event.code] };
  }
  if ((!event.code || event.code === "Unidentified") && isPhysicalArrowKey(event.key)) {
    return { kind: "arrow", arrow: event.key, direction: ARROW_DIRECTIONS[event.key] };
  }
  const navigationDirection = MOVEMENT_KEYS[event.key];
  if (navigationDirection !== undefined) {
    const id = event.code && event.code !== "Unidentified" ? event.code : event.key;
    return { kind: "direct", id, direction: navigationDirection };
  }
  return undefined;
}

/** Stable physical identifier for matching a movement keyup to its keydown. */
export function movementKeyUpId(
  event: Pick<MovementKeyInput, "key" | "code" | "location">,
): string {
  if (NUMPAD_MOVEMENT_CODES[event.code] !== undefined) return event.code;
  if (event.location === 3 && (!event.code || event.code === "Unidentified")) {
    const fallbackDir = NUMPAD_MOVEMENT_DIGITS[event.key] ?? MOVEMENT_KEYS[event.key];
    if (fallbackDir !== undefined) return `Numpad:${fallbackDir}`;
  }
  if (isPhysicalArrowKey(event.code)) return event.code;
  if ((!event.code || event.code === "Unidentified") && isPhysicalArrowKey(event.key))
    return event.key;
  return event.code && event.code !== "Unidentified" ? event.code : event.key;
}

/** Translate an unmodified navigation or numeric-keypad event to an AGI direction. */
export function movementDirection(event: MovementKeyInput): number | undefined {
  return classifyMovementKey(event)?.direction;
}

export function gameShortcuts(bindings: GameControlBinding[]) {
  return bindings.map((binding) => {
    const key = binding.key;
    let keyLabel =
      KEY_NAMES[key] ?? Object.entries(FUNCTION_KEYS).find(([, code]) => code === key)?.[0] ?? "";
    if (!keyLabel) {
      const altLetter = Object.entries(ALT_LETTER_SCANS).find(([, scan]) => scan << 8 === key)?.[0];
      if (altLetter) keyLabel = `Alt+${altLetter}`;
    }
    if (!keyLabel && key >= 1 && key <= 26) keyLabel = `Ctrl+${String.fromCharCode(64 + key)}`;
    if (!keyLabel && key >= 33 && key <= 126) keyLabel = String.fromCharCode(key);
    const labels = binding.menuItems
      .map((item) => {
        let text = item.text.trim().replace(/\s+/g, " ");
        // Remove only the matching shortcut suffix supplied by the game itself.
        if (keyLabel && text.toLowerCase().endsWith(` ${keyLabel.toLowerCase()}`))
          text = text.slice(0, -keyLabel.length).trim();
        return text;
      })
      .filter(Boolean);
    if (binding.label) labels.unshift(binding.label);
    return {
      key,
      keyLabel,
      label: [...new Set(labels)].join(" / ") || keyLabel || "Game shortcut",
      hasLabel: labels.length > 0,
      disabled: binding.menuItems.length > 0 && binding.menuItems.every((item) => !item.enabled),
      heading: [...new Set(binding.menuItems.map((item) => item.heading.trim()))].join(" / "),
    };
  });
}
