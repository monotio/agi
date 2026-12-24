import { profileById } from "../../../src/runtime/profile.ts";

/**
 * Phone keyboards shrink the visible viewport without changing the page's
 * layout width. The game is sized from the tallest visible height seen at the
 * current width, so opening the keyboard never shrinks the screen; a width
 * change (rotation) starts over.
 */
export interface ViewportLayout {
  readonly width: number;
  /** The tallest visible height at this width. */
  readonly height: number;
  /** The visible height is well below it: an on-screen keyboard is up. */
  readonly keyboard: boolean;
  /**
   * Armed when `fullscreenchange` exits before browser chrome has shrunk the
   * window: the next same-width height drop lowers `height` instead of being
   * mistaken for a phone keyboard.
   */
  readonly exitingFullscreen?: boolean;
  /** Pre-fullscreen layout height at `width` while fullscreen is active or exiting. */
  readonly preFullscreenHeight?: number;
}

interface ViewportLayoutOptions {
  /**
   * Whether a same-width height drop may be an on-screen virtual keyboard
   * (true on touch layouts; false on desktop windows).
   */
  readonly virtualKeyboard?: boolean;
}

/** A keyboard takes far more than browser chrome settling (about 60 px). */
const KEYBOARD_PX = 150;

export function nextViewportLayout(
  previous: ViewportLayout | null,
  width: number,
  visible: number,
  options?: ViewportLayoutOptions,
): ViewportLayout {
  const preFullscreenHeight =
    previous !== null && previous.width === width && !previous.exitingFullscreen
      ? previous.preFullscreenHeight
      : undefined;
  const keepPreFullscreen = (layout: ViewportLayout): ViewportLayout =>
    preFullscreenHeight !== undefined ? { ...layout, preFullscreenHeight } : layout;
  if (options?.virtualKeyboard === false) {
    return keepPreFullscreen({ width, height: visible, keyboard: false });
  }
  if (previous?.exitingFullscreen && previous.width === width) {
    const preHeight = previous.preFullscreenHeight;
    if (preHeight !== undefined && visible > preHeight) {
      return {
        width,
        height: visible,
        keyboard: false,
        exitingFullscreen: true,
        preFullscreenHeight: preHeight,
      };
    }
    if (preHeight !== undefined && preHeight - visible > KEYBOARD_PX) {
      return { width, height: preHeight, keyboard: true };
    }
    return { width, height: visible, keyboard: false };
  }
  const height =
    previous && previous.width === width ? Math.max(previous.height, visible) : visible;
  return keepPreFullscreen({ width, height, keyboard: height - visible > KEYBOARD_PX });
}

/**
 * Reconcile viewport layout across a fullscreen transition. Desktop and mobile
 * browsers often fire `fullscreenchange` on exit while `innerHeight` still
 * reflects the fullscreen monitor, then fire `resize` at the same width once
 * browser chrome returns. Arm `exitingFullscreen` only when the exit height
 * actually exceeds the pre-fullscreen height so a same-size fullscreen exit
 * cannot swallow a later phone keyboard.
 */
export function fullscreenViewportLayout(
  previous: ViewportLayout | null,
  active: boolean,
  width: number,
  visible: number,
): ViewportLayout {
  if (active) {
    const preHeight =
      previous !== null && previous.width === width
        ? (previous.preFullscreenHeight ?? previous.height)
        : visible;
    return { width, height: visible, keyboard: false, preFullscreenHeight: preHeight };
  }
  const preHeight =
    previous !== null && previous.width === width ? previous.preFullscreenHeight : undefined;
  if (
    previous !== null &&
    previous.width === width &&
    visible >= previous.height &&
    preHeight !== undefined &&
    visible > preHeight
  ) {
    return {
      width,
      height: visible,
      keyboard: false,
      exitingFullscreen: true,
      preFullscreenHeight: preHeight,
    };
  }
  return { width, height: visible, keyboard: false };
}

/** Largest aspect-correct screen that fits the stage's available width and height. */
export function stageScreenWidth(
  available: number,
  availableHeight: number,
  ratio: number,
): number {
  return Math.floor(Math.max(0, Math.min(available, availableHeight * ratio)));
}

/**
 * Active 320×200 image, separate from the monitor's blank border. NTSC/EGA
 * pixels have width:height 5:6; PAL Amiga pixels 16:15. The Amiga opens a
 * 200-line window even on a PAL display (docs/fidelity.md "Display geometry").
 */
export function displayAspect(
  profile: string | null,
  region: "ntsc" | "pal",
  monitorShape: boolean,
): number {
  if (!monitorShape) return 8 / 5;
  return profileById(profile)?.presentation === "amiga" && region === "pal" ? 128 / 75 : 4 / 3;
}

/** The `--game-ratio` and `--game-aspect` custom properties for one display aspect. */
export function gameAspectStyle(ratio: number): Record<"--game-ratio" | "--game-aspect", string> {
  const aspect = ratio === 8 / 5 ? "8 / 5" : ratio === 4 / 3 ? "4 / 3" : "128 / 75";
  return { "--game-ratio": `calc(${aspect})`, "--game-aspect": aspect };
}
