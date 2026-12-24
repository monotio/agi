/**
 * How input reaches PICTURE editor's tools (useStudioTools.ts): the canvas's
 * pointer (the active tool first, then selection and dragging), Space held
 * to pan, the rail's letters, and the keyboard cursor, which makes every
 * drawing tool and the pipette work without a pointer (WCAG 2.5.7).
 *
 * On the focused canvas the cursor sits at one logical pixel: where the
 * pointer last was, else the centre. Arrows move it 1 px (Shift: 8) and
 * Space or Enter clicks there: a line or polygon point (Enter on the last
 * point finishes it), a rect's start and then its end, a fill seed, the
 * brush's pen down and then up (moving while it is down paints), a pipette
 * pick. Esc cancels, as for the pointer. The cursor shows while the keys
 * drive the canvas: from a keyboard focus or an arrow until the pointer
 * next moves or presses on the picture.
 *
 * A tool that acts on a single press waits for a finger to lift, where the
 * finger lifts: until then it can still aim, or a second finger can make it a
 * pinch, which leaves nothing. A mouse and a pen act as they press.
 */

import { computed, getCurrentScope, onScopeDispose, shallowRef, watch } from "vue";
import type { Point } from "../../../src/studio/shapes.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../../../src/types.ts";
import type { ViewportPoint } from "../../../src/studio/viewport.ts";
import type { PanePress } from "./StudioCanvas.vue";
import { TOOL_KEYS, type StudioTool } from "./studioTools.ts";
import type { StudioSelection } from "./useStudioSelection.ts";
import type { StudioTools } from "./useStudioTools.ts";

/** What the canvas does with a press when no tool takes it: select and drag. */
interface PointerFallback {
  press(press: PanePress): void;
  drag(press: PanePress): void;
  release(press: PanePress): void;
  abort(): void;
}

export interface StudioInputOptions {
  readonly tools: StudioTools;
  /**
   * Its `canvasCell` becomes the cell under the pointer or the keyboard
   * cursor; its announcement shares the live region with the cursor.
   */
  readonly selection: Pick<StudioSelection, "canvasCell" | "announcement">;
  /** What a press no tool takes does: select and drag. */
  readonly fallback: PointerFallback;
  /** The focusable canvas stage. */
  readonly stage: () => HTMLElement | null;
  /** G: show or hide the Stand-in probe. */
  readonly probe?: () => void;
  /**
   * Where a held Space or Alt can be let go outside the studio: a keyup
   * anywhere, the window losing focus, the page hiding. Defaults to the
   * page's own window and document; absent (in Node) nothing listens.
   */
  readonly host?: KeyReleaseHost | null;
}

/** The window and document a held key's release can land on. */
interface KeyReleaseHost {
  readonly window: EventTarget;
  readonly document: EventTarget;
}

const pageHost = (): KeyReleaseHost | null =>
  typeof window === "undefined" ? null : { window, document };

/** Tools the keyboard cursor drives. */
const CURSOR_TOOLS: readonly StudioTool[] = [
  "line",
  "rect",
  "polygon",
  "fill",
  "brush",
  "pipette",
  "walk",
  "door",
  "edge",
];
/** Tools whose whole act is one press. */
const TAP_TOOLS: readonly StudioTool[] = ["line", "polygon", "fill", "pipette", "walk", "edge"];
const CENTRE: Point = { x: SCREEN_WIDTH / 2, y: SCREEN_HEIGHT / 2 };
const isOnSurface = ({ x, y }: Point): boolean =>
  x >= 0 && x < SCREEN_WIDTH && y >= 0 && y < SCREEN_HEIGHT;
const onSurface = ({ x, y }: Point): Point => ({
  x: Math.min(SCREEN_WIDTH - 1, Math.max(0, x)),
  y: Math.min(SCREEN_HEIGHT - 1, Math.max(0, y)),
});
const CANVAS_SELECT =
  "Canvas. Click an item to select it, or drag a box to select the items inside it; Shift adds to the selection. Drag the selection to move it; the Point tool, A, drags its points. Arrow keys nudge the selection 1 pixel (Shift: 8); Alt+arrows step through items in draw order, Shift+Alt+arrows add the next one. Command or Control plus backslash hides the side panels; question mark lists every key.";
const CANVAS_DRAW =
  "Canvas. Arrow keys move the drawing cursor 1 pixel (Shift: 8); Space or Enter clicks at it; Escape cancels. Command or Control plus backslash hides the side panels; question mark lists every key.";

export function useStudioInput(options: StudioInputOptions) {
  const { tools, selection, fallback } = options;
  /** The keyboard cursor's cell: it follows the pointer, and the arrows move it. */
  const cell = shallowRef<Point>(CENTRE);
  /** The keys drive the canvas, not the pointer. */
  const keyboard = shallowRef(false);
  const active = computed(() => CURSOR_TOOLS.includes(tools.tool.value));
  /** The polite live region: the latest of the selection's words and the cursor's. */
  const spoken = shallowRef(selection.announcement.value);
  watch(selection.announcement, (text) => (spoken.value = text));

  /** The keys take the canvas: the cursor shows where the pointer last was. */
  function take(): void {
    if (keyboard.value) return;
    keyboard.value = true;
    tools.hover(cell.value);
    selection.canvasCell.value = cell.value;
  }

  /** An arrow on the canvas; false when the tool takes no cursor (the arrows nudge). */
  function move(dx: number, dy: number): boolean {
    if (!active.value) return false;
    take();
    const next = onSurface({ x: cell.value.x + dx, y: cell.value.y + dy });
    cell.value = next;
    tools.hover(next);
    tools.dragTo(next, false);
    selection.canvasCell.value = next;
    spoken.value = `x ${next.x} y ${next.y}`;
    return true;
  }

  /** Space or Enter on the canvas: a click at the cursor; false when the tool takes none. */
  function click(enter: boolean): boolean {
    if (!active.value) return false;
    take();
    const at = cell.value;
    const tool = tools.tool.value;
    if (tools.settling()) {
      tools.settleDrag();
      if (tool === "brush") spoken.value = "Pen up";
      return true;
    }
    const last = tools.path.value?.tool === tool ? tools.path.value.points.at(-1) : undefined;
    if (enter && last?.x === at.x && last.y === at.y) tools.finish();
    else tools.pressAt(at, false);
    if (tools.stroke.value) spoken.value = `Pen down at x ${at.x} y ${at.y}`;
    else if (tools.rect.value) spoken.value = `Rect from x ${at.x} y ${at.y}`;
    else if (tool === "door" && tools.settling())
      spoken.value = `Door box from x ${at.x} y ${at.y}; move and press Space to finish`;
    return true;
  }

  /** The canvas took focus (by keyboard, the cursor shows) or lost it. */
  function focus(event: FocusEvent): void {
    if ((event.target as Element).matches(":focus-visible")) take();
  }
  function blur(): void {
    if (keyboard.value) selection.canvasCell.value = undefined;
    keyboard.value = false;
  }

  /**
   * Space on the studio pans with any tool while held, except on a control
   * it would press, and on the canvas while the keys drive a cursor tool:
   * there it clicks (studioKeys.ts).
   */
  function spaceKey(event: KeyboardEvent, down: boolean): boolean {
    if (event.key !== " " || event.metaKey || event.ctrlKey || event.altKey) return false;
    const target = event.target as Element | null;
    if (down && target?.closest("button, input, select, textarea, [role=radio], [role=treeitem]"))
      return false;
    if (down && keyboard.value && active.value && target !== null && target === options.stage())
      return false;
    tools.spaceHeld.value = down;
    return true;
  }

  /** Alt is held: the Select and Point tools show where an Alt+click adds a point. */
  const altHeld = shallowRef(false);

  // A Space released outside the studio (another element stops its keyup,
  // the window blurs, the tab hides) never reaches `spaceKey`: pan mode would
  // stick until the next Space. Any of these lets go of it, and of Alt.
  const host = options.host === undefined ? pageHost() : options.host;
  if (host) {
    const release = (): void => {
      tools.spaceHeld.value = false;
      altHeld.value = false;
    };
    const keydown = (event: Event): void => {
      if ((event as KeyboardEvent).key === "Alt") altHeld.value = true;
    };
    const keyup = (event: Event): void => {
      const { key } = event as KeyboardEvent;
      if (key === " ") tools.spaceHeld.value = false;
      else if (key === "Alt") altHeld.value = false;
    };
    const capture = { capture: true };
    host.window.addEventListener("keydown", keydown, capture);
    host.window.addEventListener("keyup", keyup, capture);
    host.window.addEventListener("blur", release);
    host.document.addEventListener("visibilitychange", release);
    if (getCurrentScope())
      onScopeDispose(() => {
        host.window.removeEventListener("keydown", keydown, capture);
        host.window.removeEventListener("keyup", keyup, capture);
        host.window.removeEventListener("blur", release);
        host.document.removeEventListener("visibilitychange", release);
      });
  }

  /** A rail letter (lower-cased): pick its tool, or toggle the probe; false for other keys. */
  function shortcut(key: string): boolean {
    const next = TOOL_KEYS[key];
    if (next === "probe") options.probe?.();
    else if (next) tools.setTool(next);
    return next !== undefined;
  }

  /** The canvas's pointer input: the active tool takes it first, then `fallback` (selection and drags). */
  let aiming = false;
  /** Where a finger that has not lifted would act; nowhere once it has left the picture. */
  function aim(at: ViewportPoint | undefined): void {
    pointer.hover(at && isOnSurface(at) ? at : undefined);
  }
  const pointer = {
    press: (pressed: PanePress) => {
      keyboard.value = false;
      aiming =
        pressed.event.pointerType === "touch" &&
        TAP_TOOLS.includes(tools.tool.value) &&
        !tools.panning.value;
      if (aiming) aim(pressed.cell);
      else if (!tools.press(pressed)) fallback.press(pressed);
    },
    drag: (pressed: PanePress) => {
      if (aiming) return aim(pressed.cell);
      tools.drag(pressed);
      fallback.drag(pressed);
    },
    release: (pressed: PanePress) => {
      if (aiming) {
        aiming = false;
        aim(undefined);
        if (isOnSurface(pressed.cell)) tools.press(pressed);
      }
      tools.release(pressed);
      fallback.release(pressed);
    },
    abort: () => {
      if (aiming) aim(undefined);
      aiming = false;
      tools.abort();
      fallback.abort();
    },
    hover: (at: ViewportPoint | undefined) => {
      // The pointer moving over the picture takes the canvas back from the keys.
      if (at) {
        keyboard.value = false;
        cell.value = onSurface(at);
      }
      selection.canvasCell.value = at;
      tools.hover(at);
    },
  };

  return {
    cell,
    keyboard,
    spoken,
    altHeld,
    /** StudioToolOverlay's props: the tools' own, and the crosshair while the keys drive. */
    overlay: computed(() => ({
      ...tools.overlay.value,
      crosshair: keyboard.value && active.value ? cell.value : null,
    })),
    /** The canvas's accessible name, with the keys the active tool takes. */
    label: computed(() => (active.value ? CANVAS_DRAW : CANVAS_SELECT)),
    move,
    click,
    focus,
    blur,
    spaceKey,
    shortcut,
    pointer,
  };
}
