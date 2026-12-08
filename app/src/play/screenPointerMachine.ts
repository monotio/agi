/**
 * Pure state machine for game-screen pointer gestures:
 * - tracks the initiating pointerId, button, pointerType, and right-button owner
 * - isolates secondary fingers during multi-touch and scopes click suppression by pointerId
 * - retires stale uncaptured mouse presses released outside the screen or window
 * - classifies Amiga right-drag menu, touch title-bar long press, Create room
 *   context menu, and taps without coupling gesture classification to tap meaning
 *
 * Zero DOM or timer dependencies: callers execute the returned effects and
 * report frame-coalesced move/timeout results back to the machine.
 */

export const LONG_PRESS_MS = 500;
/** Rows 0..10 are the Amiga title bar; a long press there opens the strip on touch. */
export const TITLE_BAR_BOTTOM = 10;

type RightButtonOwner = "create" | "strip" | "game" | "browser" | "cancelled";

export interface ScreenPointerContext {
  readonly inspectorDocked: boolean;
  readonly presentation: string;
  readonly amigaMenuReady: boolean;
  readonly amigaMenuOpen: boolean;
}

export interface ScreenPointerDownEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly button: number;
  readonly isPrimary: boolean;
  readonly clientX: number;
  readonly clientY: number;
  /** Frame pixel when the pointer started inside the Amiga title bar; null otherwise. */
  readonly titleBarPoint: { readonly x: number; readonly y: number } | null;
  /** Clamped frame pixel for an Amiga menu drag; null when the canvas has no box. */
  readonly menuPoint: { readonly x: number; readonly y: number } | null;
}

interface ScreenPointerEvent {
  readonly pointerId: number;
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
}

interface ScreenClickEvent {
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerId?: number | undefined;
  readonly pointerType?: string | undefined;
}

interface ScreenContextMenuEvent {
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
}

type ActiveScreenGesture =
  | {
      readonly kind: "menu-drag";
      readonly pointerId: number;
      readonly pointerType: string;
      readonly button: number;
    }
  | {
      readonly kind: "long-press";
      readonly pointerId: number;
      readonly pointerType: string;
      readonly button: number;
      readonly point: { readonly x: number; readonly y: number };
      readonly timerId: number;
      readonly fired: boolean;
    }
  | {
      readonly kind: "pointer";
      readonly pointerId: number;
      readonly pointerType: string;
      readonly button: number;
    };

type CompletedScreenGesture =
  | {
      readonly kind: "tap";
      readonly pointerId: number;
      readonly pointerType: string;
      readonly button: number;
      readonly clientX: number;
      readonly clientY: number;
    }
  | {
      readonly kind: "suppress-click";
      readonly pointerId: number;
      readonly pointerType: string;
      readonly button: number;
      readonly clientX: number;
      readonly clientY: number;
    };

interface SuppressedClickEntry {
  readonly pointerId: number;
  readonly button: number;
}

interface ConcurrentMouseEntry {
  readonly pointerId: number;
  readonly button: number;
  readonly released: boolean;
}

interface ScreenPointerState {
  readonly active: ActiveScreenGesture | null;
  readonly completed: CompletedScreenGesture | null;
  readonly suppressedClicks: readonly SuppressedClickEntry[];
  readonly concurrentMice: readonly ConcurrentMouseEntry[];
  readonly rightButtonOwner: RightButtonOwner | null;
  readonly nextTimerId: number;
}

export type ScreenPointerEffect =
  | { readonly type: "preventDefault" }
  | { readonly type: "capturePointer"; readonly pointerId: number }
  | { readonly type: "releasePointer"; readonly pointerId: number }
  | { readonly type: "cancelMoveFrame" }
  | { readonly type: "startLongPress"; readonly timerId: number; readonly delayMs: number }
  | { readonly type: "cancelLongPress"; readonly timerId: number }
  | { readonly type: "menuOpen"; readonly x: number; readonly y: number }
  | { readonly type: "menuOpenSticky"; readonly x: number; readonly y: number }
  | { readonly type: "menuRelease"; readonly clientX: number; readonly clientY: number }
  | { readonly type: "menuCancel" }
  | { readonly type: "openCreateRoomMenu"; readonly clientX: number; readonly clientY: number }
  | { readonly type: "clearCreateRoomMenu" }
  | { readonly type: "amigaRightButton" }
  | {
      readonly type: "tap";
      readonly pointerType: string;
      readonly button: number;
      readonly clientX: number;
      readonly clientY: number;
    };

interface ScreenPointerTransition {
  readonly state: ScreenPointerState;
  readonly effects: readonly ScreenPointerEffect[];
}

export function createScreenPointerState(): ScreenPointerState {
  return {
    active: null,
    completed: null,
    suppressedClicks: [],
    concurrentMice: [],
    rightButtonOwner: null,
    nextTimerId: 1,
  };
}

/**
 * Resolve the right mouse button's owner for the current mode and Amiga menu
 * state. Create owns the button from the mode switch; on Amiga Play Intuition
 * owns it while the strip can open or is open, else the game's double-click.
 */
function resolveRightButtonOwner(ctx: ScreenPointerContext, menuDrag: boolean): RightButtonOwner {
  if (ctx.inspectorDocked) return "create";
  if (ctx.presentation !== "amiga") return "browser";
  return ctx.amigaMenuReady || ctx.amigaMenuOpen || menuDrag ? "strip" : "game";
}

function cancelActiveEffects(active: ActiveScreenGesture | null): ScreenPointerEffect[] {
  if (active === null) return [];
  if (active.kind === "menu-drag") {
    return [{ type: "cancelMoveFrame" }, { type: "menuCancel" }];
  }
  if (active.kind === "long-press") {
    return active.fired
      ? [{ type: "cancelMoveFrame" }]
      : [{ type: "cancelLongPress", timerId: active.timerId }, { type: "cancelMoveFrame" }];
  }
  return [];
}

export function screenPointerDown(
  state: ScreenPointerState,
  ev: ScreenPointerDownEvent,
  ctx: ScreenPointerContext,
): ScreenPointerTransition {
  // An ordinary mouse press holds no pointer capture: if the button was
  // released outside the window without delivering pointerup, retire it when a
  // new pointer starts so subsequent touch taps are never wedged.
  const staleUncapturedMouse =
    state.active !== null &&
    state.active.kind === "pointer" &&
    state.active.pointerType === "mouse";

  // Isolate secondary pointers while an initiating touch/pen or captured menu
  // drag owns the screen, while noting a concurrent hardware mouse press so its
  // subsequent click is never mistaken for a WebKit synthetic touch click.
  if (state.active !== null && state.active.pointerId !== ev.pointerId && !staleUncapturedMouse) {
    if (ev.pointerType !== "mouse") return { state, effects: [] };
    return {
      state: {
        ...state,
        concurrentMice: [
          ...state.concurrentMice.filter((entry) => entry.pointerId !== ev.pointerId),
          { pointerId: ev.pointerId, button: ev.button, released: false },
        ],
      },
      effects: [],
    };
  }

  // Same pointer pressing again without a prior release cleanly retires its stale gesture.
  const effects: ScreenPointerEffect[] = cancelActiveEffects(state.active);
  const suppressedClicks = state.suppressedClicks.filter(
    (entry) => entry.pointerId !== ev.pointerId,
  );
  const concurrentMice: readonly ConcurrentMouseEntry[] = [];
  const rightButtonOwner =
    ev.button === 2 ? resolveRightButtonOwner(ctx, false) : state.rightButtonOwner;

  if (
    ev.button === 2 &&
    ev.pointerType === "mouse" &&
    rightButtonOwner === "strip" &&
    ctx.amigaMenuReady
  ) {
    if (ev.menuPoint === null) {
      return {
        effects,
        state: {
          ...state,
          active: null,
          completed: null,
          suppressedClicks,
          concurrentMice,
          rightButtonOwner,
        },
      };
    }
    effects.push(
      { type: "preventDefault" },
      { type: "capturePointer", pointerId: ev.pointerId },
      { type: "menuOpen", x: ev.menuPoint.x, y: ev.menuPoint.y },
    );
    return {
      effects,
      state: {
        ...state,
        active: {
          kind: "menu-drag",
          pointerId: ev.pointerId,
          pointerType: ev.pointerType,
          button: ev.button,
        },
        completed: null,
        suppressedClicks,
        concurrentMice,
        rightButtonOwner,
      },
    };
  }

  if (
    ev.button === 0 &&
    ev.pointerType !== "mouse" &&
    ev.isPrimary &&
    ctx.amigaMenuReady &&
    !ctx.amigaMenuOpen &&
    ev.titleBarPoint !== null
  ) {
    const timerId = state.nextTimerId;
    effects.push({ type: "startLongPress", timerId, delayMs: LONG_PRESS_MS });
    return {
      effects,
      state: {
        ...state,
        active: {
          kind: "long-press",
          pointerId: ev.pointerId,
          pointerType: ev.pointerType,
          button: ev.button,
          point: ev.titleBarPoint,
          timerId,
          fired: false,
        },
        completed: null,
        suppressedClicks,
        concurrentMice,
        rightButtonOwner,
        nextTimerId: timerId + 1,
      },
    };
  }

  return {
    effects,
    state: {
      ...state,
      active: {
        kind: "pointer",
        pointerId: ev.pointerId,
        pointerType: ev.pointerType,
        button: ev.button,
      },
      completed: null,
      suppressedClicks,
      concurrentMice,
      rightButtonOwner,
    },
  };
}

/** Whether a `pointermove` for `pointerId` needs frame-coalesced tracking. */
export function screenPointerMoveRole(
  state: ScreenPointerState,
  pointerId: number,
): "none" | "menu-drag" | "long-press" {
  if (state.active === null || state.active.pointerId !== pointerId) return "none";
  if (state.active.kind === "menu-drag") return "menu-drag";
  if (state.active.kind === "long-press" && !state.active.fired) return "long-press";
  return "none";
}

export function screenPointerLongPressMoved(
  state: ScreenPointerState,
  pointerId: number,
  onTitleBar: boolean,
): ScreenPointerTransition {
  if (
    state.active === null ||
    state.active.kind !== "long-press" ||
    state.active.pointerId !== pointerId ||
    state.active.fired ||
    onTitleBar
  ) {
    return { state, effects: [] };
  }
  return {
    effects: [{ type: "cancelLongPress", timerId: state.active.timerId }],
    state: {
      ...state,
      active: {
        kind: "pointer",
        pointerId: state.active.pointerId,
        pointerType: state.active.pointerType,
        button: state.active.button,
      },
    },
  };
}

export function screenPointerLongPressTimeout(
  state: ScreenPointerState,
  timerId: number,
  amigaMenuReady: boolean,
): ScreenPointerTransition {
  if (
    state.active === null ||
    state.active.kind !== "long-press" ||
    state.active.timerId !== timerId ||
    state.active.fired
  ) {
    return { state, effects: [] };
  }
  if (!amigaMenuReady) {
    return {
      effects: [],
      state: {
        ...state,
        active: {
          kind: "pointer",
          pointerId: state.active.pointerId,
          pointerType: state.active.pointerType,
          button: state.active.button,
        },
      },
    };
  }
  return {
    effects: [{ type: "menuOpenSticky", x: state.active.point.x, y: state.active.point.y }],
    state: {
      ...state,
      active: { ...state.active, fired: true },
    },
  };
}

export function screenPointerUp(
  state: ScreenPointerState,
  ev: ScreenPointerEvent,
): ScreenPointerTransition {
  const active = state.active;
  if (active === null || active.pointerId !== ev.pointerId) {
    if (
      !state.concurrentMice.some(
        (entry) =>
          entry.pointerId === ev.pointerId && entry.button === ev.button && !entry.released,
      )
    ) {
      return { state, effects: [] };
    }
    return {
      effects: [],
      state: {
        ...state,
        concurrentMice: state.concurrentMice.map((entry) =>
          entry.pointerId === ev.pointerId && entry.button === ev.button
            ? { ...entry, released: true }
            : entry,
        ),
      },
    };
  }

  if (active.kind === "menu-drag") {
    if (ev.button !== 2) return { state, effects: [] };
    return {
      effects: [
        { type: "cancelMoveFrame" },
        { type: "releasePointer", pointerId: ev.pointerId },
        { type: "menuRelease", clientX: ev.clientX, clientY: ev.clientY },
      ],
      state: {
        ...state,
        active: null,
        completed: null,
      },
    };
  }

  if (active.kind === "long-press") {
    const effects: ScreenPointerEffect[] = active.fired
      ? [{ type: "cancelMoveFrame" }]
      : [{ type: "cancelLongPress", timerId: active.timerId }, { type: "cancelMoveFrame" }];
    const suppressedClicks =
      active.fired && active.button === 0
        ? [
            ...state.suppressedClicks.filter((entry) => entry.pointerId !== active.pointerId),
            { pointerId: active.pointerId, button: active.button },
          ]
        : state.suppressedClicks;
    return {
      effects,
      state: {
        ...state,
        active: null,
        suppressedClicks,
        completed:
          active.button === 0
            ? {
                kind: active.fired ? "suppress-click" : "tap",
                pointerId: active.pointerId,
                pointerType: active.pointerType,
                button: active.button,
                clientX: ev.clientX,
                clientY: ev.clientY,
              }
            : null,
      },
    };
  }

  return {
    effects: [],
    state: {
      ...state,
      active: null,
      completed:
        active.button === 0
          ? {
              kind: "tap",
              pointerId: active.pointerId,
              pointerType: active.pointerType,
              button: active.button,
              clientX: ev.clientX,
              clientY: ev.clientY,
            }
          : null,
    },
  };
}

export function screenPointerLostCapture(
  state: ScreenPointerState,
  pointerId: number,
): ScreenPointerTransition {
  // Implicit lostpointercapture fires after pointerup on touch/captured drags:
  // when no matching gesture is active, preserve completed click suppressions.
  if (state.active === null || state.active.pointerId !== pointerId) {
    return { state, effects: [] };
  }
  return {
    effects: cancelActiveEffects(state.active),
    state: {
      ...state,
      active: null,
      completed: state.completed?.pointerId === pointerId ? null : state.completed,
    },
  };
}

export function screenPointerCancel(
  state: ScreenPointerState,
  pointerId?: number,
): ScreenPointerTransition {
  if (pointerId !== undefined) {
    const nextSuppressed = state.suppressedClicks.filter((entry) => entry.pointerId !== pointerId);
    const nextConcurrentMice = state.concurrentMice.filter(
      (entry) => entry.pointerId !== pointerId,
    );
    const activeMatches = state.active !== null && state.active.pointerId === pointerId;
    if (!activeMatches) {
      if (
        nextSuppressed.length === state.suppressedClicks.length &&
        nextConcurrentMice.length === state.concurrentMice.length
      ) {
        return { state, effects: [] };
      }
      return {
        effects: [],
        state: {
          ...state,
          suppressedClicks: nextSuppressed,
          concurrentMice: nextConcurrentMice,
          completed: state.completed?.pointerId === pointerId ? null : state.completed,
        },
      };
    }
    return {
      effects: cancelActiveEffects(state.active),
      state: {
        ...state,
        active: null,
        completed: null,
        suppressedClicks: nextSuppressed,
        concurrentMice: nextConcurrentMice,
      },
    };
  }
  const effects = cancelActiveEffects(state.active);
  if (
    state.active === null &&
    state.completed === null &&
    state.suppressedClicks.length === 0 &&
    state.concurrentMice.length === 0
  ) {
    return { state, effects: [] };
  }
  return {
    effects,
    state: {
      ...state,
      active: null,
      completed: null,
      suppressedClicks: [],
      concurrentMice: [],
    },
  };
}

export function screenPointerModeChange(
  state: ScreenPointerState,
  inspectorDocked: boolean,
): ScreenPointerTransition {
  const effects = cancelActiveEffects(state.active);
  let rightButtonOwner = state.rightButtonOwner;
  if (!inspectorDocked) {
    effects.push({ type: "clearCreateRoomMenu" });
    if (rightButtonOwner === "create") rightButtonOwner = "cancelled";
  }
  return {
    effects,
    state: {
      ...state,
      active: null,
      completed: null,
      suppressedClicks: [],
      concurrentMice: [],
      rightButtonOwner,
    },
  };
}

export function screenPointerContextMenu(
  state: ScreenPointerState,
  ev: ScreenContextMenuEvent,
  ctx: ScreenPointerContext,
): ScreenPointerTransition {
  const consumePressed = ev.button === 2 && state.rightButtonOwner !== null;
  const owner = consumePressed
    ? state.rightButtonOwner!
    : resolveRightButtonOwner(ctx, state.active?.kind === "menu-drag");
  const nextState: ScreenPointerState = consumePressed
    ? { ...state, rightButtonOwner: null }
    : state;

  if (owner === "cancelled" || owner === "strip") {
    return { state: nextState, effects: [{ type: "preventDefault" }] };
  }
  if (owner === "create") {
    return {
      state: nextState,
      effects: [
        { type: "preventDefault" },
        { type: "openCreateRoomMenu", clientX: ev.clientX, clientY: ev.clientY },
      ],
    };
  }
  if (owner === "game") {
    return { state: nextState, effects: [{ type: "amigaRightButton" }] };
  }
  return { state: nextState, effects: [] };
}

export function screenPointerClick(
  state: ScreenPointerState,
  ev: ScreenClickEvent,
): ScreenPointerTransition {
  const hasPointerId = ev.pointerId !== undefined && ev.pointerId >= 0;

  if (hasPointerId) {
    const suppressedIndex = state.suppressedClicks.findIndex(
      (entry) => entry.pointerId === ev.pointerId && entry.button === ev.button,
    );
    if (suppressedIndex !== -1) {
      return {
        effects: [],
        state: {
          ...state,
          suppressedClicks: state.suppressedClicks.filter((_, i) => i !== suppressedIndex),
          completed: state.completed?.pointerId === ev.pointerId ? null : state.completed,
        },
      };
    }

    if (
      state.completed?.kind === "tap" &&
      state.completed.pointerId === ev.pointerId &&
      state.completed.button === ev.button
    ) {
      return {
        state: { ...state, completed: null },
        effects: [
          {
            type: "tap",
            pointerType: state.completed.pointerType,
            button: ev.button,
            clientX: ev.clientX,
            clientY: ev.clientY,
          },
        ],
      };
    }

    if (
      state.active?.kind === "pointer" &&
      state.active.pointerId === ev.pointerId &&
      state.active.button === ev.button
    ) {
      return {
        state: { ...state, active: null },
        effects: [
          {
            type: "tap",
            pointerType: state.active.pointerType,
            button: ev.button,
            clientX: ev.clientX,
            clientY: ev.clientY,
          },
        ],
      };
    }

    const concurrentMouseIndex = state.concurrentMice.findIndex(
      (entry) => entry.pointerId === ev.pointerId && entry.button === ev.button && entry.released,
    );
    if (concurrentMouseIndex !== -1) {
      return {
        state: {
          ...state,
          concurrentMice: state.concurrentMice.filter((_, i) => i !== concurrentMouseIndex),
        },
        effects: [
          {
            type: "tap",
            pointerType: "mouse",
            button: ev.button,
            clientX: ev.clientX,
            clientY: ev.clientY,
          },
        ],
      };
    }

    // WebKit synthesizes click after touchend as a default mouse PointerEvent
    // (pointerId 1, pointerType "mouse") at the touch release coordinates even
    // though touch pointerdown/pointerup ran under pointerId 0 without any mouse
    // pointerdown. Match that pending non-mouse completion at its release spot
    // while keeping concurrent mouse presses and secondary touch/pen isolated.
    if (
      state.active === null &&
      state.completed !== null &&
      state.completed.button === ev.button &&
      state.completed.pointerType !== "mouse" &&
      (!ev.pointerType || ev.pointerType === "mouse") &&
      Math.abs(ev.clientX - state.completed.clientX) <= 2 &&
      Math.abs(ev.clientY - state.completed.clientY) <= 2
    ) {
      const completed = state.completed;
      if (completed.kind === "suppress-click") {
        return {
          effects: [],
          state: {
            ...state,
            completed: null,
            suppressedClicks: state.suppressedClicks.filter(
              (entry) => entry.pointerId !== completed.pointerId,
            ),
          },
        };
      }
      return {
        state: { ...state, completed: null },
        effects: [
          {
            type: "tap",
            pointerType: completed.pointerType,
            button: ev.button,
            clientX: ev.clientX,
            clientY: ev.clientY,
          },
        ],
      };
    }

    // Do not consume another pointer's pending completion or suppression.
    const pointerType = ev.pointerType && ev.pointerType.length > 0 ? ev.pointerType : "mouse";
    return {
      state,
      effects: [
        {
          type: "tap",
          pointerType,
          button: ev.button,
          clientX: ev.clientX,
          clientY: ev.clientY,
        },
      ],
    };
  }

  // Fallback for synthetic MouseEvent clicks without a pointerId.
  const completed = state.completed;
  if (completed?.kind === "suppress-click" && completed.button === ev.button) {
    return {
      effects: [],
      state: {
        ...state,
        completed: null,
        suppressedClicks: state.suppressedClicks.filter(
          (entry) => entry.pointerId !== completed.pointerId,
        ),
      },
    };
  }

  const matchedActive =
    completed === null && state.active?.kind === "pointer" && state.active.button === ev.button;
  const nextState: ScreenPointerState =
    completed !== null
      ? { ...state, completed: null }
      : matchedActive
        ? { ...state, active: null }
        : state;
  const pointerType =
    completed?.kind === "tap" && completed.button === ev.button
      ? completed.pointerType
      : matchedActive
        ? state.active!.pointerType
        : "mouse";

  return {
    state: nextState,
    effects: [
      {
        type: "tap",
        pointerType,
        button: ev.button,
        clientX: ev.clientX,
        clientY: ev.clientY,
      },
    ],
  };
}
