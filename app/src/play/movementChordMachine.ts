/**
 * Pure state machine for keyboard movement input (physical arrow keys, direct
 * numpad/navigation keys, optional physical-arrow diagonal chording, cycle-aware
 * quick-tap release separation, and ownership-loss cleanup).
 *
 * Key/keypad classification is shared with `gameControls.ts`. Zero DOM
 * dependencies: callers execute returned effects or use `createMovementDriver`.
 */
import {
  ARROW_DIRECTIONS,
  classifyMovementKey,
  isPhysicalArrowKey,
  movementKeyUpId,
  type MovementKeyInput,
  type PhysicalArrowKey,
} from "./gameControls.ts";

/** Shorter than one game cycle at normal speed (50 ms). */
export const CHORD_WINDOW_MS = 40;

/**
 * Fallback delay before releasing a quick single-arrow tap in holdToMove if no
 * engine cycle advance is reported (exceeds slow 100-200 ms AGI cycles; normal
 * play releases earlier on the first `movementEngineCycle` / `notifyCycle`).
 */
export const QUICK_TAP_RELEASE_MS = 250;

export interface MovementKeyEvent extends MovementKeyInput {
  readonly repeat?: boolean;
}

export interface MovementContext {
  readonly holdToMove: boolean;
  readonly runId: number;
  /** Physical-arrow chord delay in ms. Default 0 (immediate dispatch). */
  readonly chordWindowMs?: number;
  /** Combine perpendicular held physical arrows into diagonals. Defaults to `(chordWindowMs ?? 0) > 0`. */
  readonly arrowDiagonals?: boolean;
  /** Current engine cycle count, used to hold a quick tap across at least one cycle. */
  readonly cycle?: number;
}

type MovementEffect =
  | { readonly type: "direction"; readonly dir: number; readonly runId: number }
  | { readonly type: "release"; readonly runId: number }
  | { readonly type: "scheduleChord"; readonly timerId: number; readonly delayMs: number }
  | { readonly type: "cancelChord"; readonly timerId: number }
  | { readonly type: "scheduleTapRelease"; readonly timerId: number; readonly delayMs: number }
  | { readonly type: "cancelTapRelease"; readonly timerId: number };

interface PendingChord {
  readonly timerId: number;
  readonly arrow: PhysicalArrowKey;
  readonly direction: number;
  readonly runId: number;
}

interface PendingTapRelease {
  readonly timerId: number;
  readonly runId: number;
  readonly armedCycle: number;
}

interface HeldArrowEntry {
  readonly arrow: PhysicalArrowKey;
  readonly order: number;
}

interface DirectKeyEntry {
  readonly id: string;
  readonly direction: number;
  readonly order: number;
}

interface MovementChordState {
  readonly heldArrows: readonly HeldArrowEntry[];
  readonly heldDirect: readonly DirectKeyEntry[];
  readonly pendingChord: PendingChord | null;
  readonly pendingTapRelease: PendingTapRelease | null;
  /** Cycle at which a pending hold.key arrow was flushed, so same-cycle release defers one cycle. */
  readonly flushedCycle: number | null;
  readonly deliveredDir: number;
  readonly deliveredRunId: number | null;
  readonly nextPressOrder: number;
  readonly nextTimerId: number;
}

interface MovementTransition {
  readonly state: MovementChordState;
  readonly handled: boolean;
  readonly effects: readonly MovementEffect[];
}

function resolveArrowDirection(
  heldArrows: readonly HeldArrowEntry[],
  allowDiagonals: boolean,
): number {
  let dx = 0;
  let dy = 0;
  for (const { arrow } of heldArrows) {
    if (arrow === "ArrowRight") dx += 1;
    else if (arrow === "ArrowLeft") dx -= 1;
    else if (arrow === "ArrowDown") dy += 1;
    else if (arrow === "ArrowUp") dy -= 1;
  }
  if (dx === 0 && dy === 0) return 0;
  if (dx === 0) return dy < 0 ? 1 : 5;
  if (dy === 0) return dx > 0 ? 3 : 7;
  if (allowDiagonals) {
    if (dx > 0 && dy < 0) return 2;
    if (dx > 0 && dy > 0) return 4;
    if (dx < 0 && dy > 0) return 6;
    return 8;
  }
  // Cardinal-only mode: both axes are non-cancelled, so pick the most recent
  // arrow pressed.
  const latest = heldArrows[heldArrows.length - 1];
  return latest !== undefined ? ARROW_DIRECTIONS[latest.arrow] : 0;
}

function latestActiveSource(
  heldArrows: readonly HeldArrowEntry[],
  heldDirect: readonly DirectKeyEntry[],
): "arrow" | "direct" | null {
  const arrowOrder = heldArrows.length > 0 ? heldArrows[heldArrows.length - 1]!.order : -1;
  const directOrder = heldDirect.length > 0 ? heldDirect[heldDirect.length - 1]!.order : -1;
  if (arrowOrder === -1 && directOrder === -1) return null;
  return directOrder > arrowOrder ? "direct" : "arrow";
}

function chordConfig(ctx: MovementContext): { windowMs: number; allowDiagonals: boolean } {
  const windowMs = Math.max(0, ctx.chordWindowMs ?? 0);
  const allowDiagonals = ctx.arrowDiagonals ?? windowMs > 0;
  return { windowMs, allowDiagonals };
}

function sameDeliveredHoldHeading(
  state: MovementChordState,
  ctx: MovementContext,
  dir: number,
  runId: number,
): boolean {
  return ctx.holdToMove && state.deliveredRunId === runId && state.deliveredDir === dir;
}

export function createMovementChordState(): MovementChordState {
  return {
    heldArrows: [],
    heldDirect: [],
    pendingChord: null,
    pendingTapRelease: null,
    flushedCycle: null,
    deliveredDir: 0,
    deliveredRunId: null,
    nextPressOrder: 1,
    nextTimerId: 1,
  };
}

export function movementKeyDown(
  state: MovementChordState,
  event: MovementKeyEvent,
  ctx: MovementContext,
): MovementTransition {
  const classified = classifyMovementKey(event);
  if (classified === undefined) return { state, handled: false, effects: [] };

  if (event.repeat) return { state, handled: true, effects: [] };

  const effects: MovementEffect[] = [];

  if (classified.kind === "direct") {
    if (state.heldDirect.some((entry) => entry.id === classified.id)) {
      return { state, handled: true, effects: [] };
    }
    if (state.pendingTapRelease !== null) {
      effects.push({ type: "cancelTapRelease", timerId: state.pendingTapRelease.timerId });
    }
    if (state.pendingChord !== null) {
      effects.push({ type: "cancelChord", timerId: state.pendingChord.timerId });
      if (!ctx.holdToMove && state.pendingChord.runId === ctx.runId) {
        effects.push({
          type: "direction",
          dir: state.pendingChord.direction,
          runId: state.pendingChord.runId,
        });
      }
    }
    if (!sameDeliveredHoldHeading(state, ctx, classified.direction, ctx.runId)) {
      effects.push({ type: "direction", dir: classified.direction, runId: ctx.runId });
    }
    const order = state.nextPressOrder;
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldDirect: [
          ...state.heldDirect,
          { id: classified.id, direction: classified.direction, order },
        ],
        pendingChord: null,
        pendingTapRelease: null,
        flushedCycle: null,
        deliveredDir: classified.direction,
        deliveredRunId: ctx.runId,
        nextPressOrder: order + 1,
      },
    };
  }

  // Physical arrow key.
  if (state.heldArrows.some((entry) => entry.arrow === classified.arrow)) {
    return { state, handled: true, effects: [] };
  }

  if (state.pendingTapRelease !== null) {
    effects.push({ type: "cancelTapRelease", timerId: state.pendingTapRelease.timerId });
  }

  const order = state.nextPressOrder;
  const nextHeldArrows = [...state.heldArrows, { arrow: classified.arrow, order }];
  const { windowMs, allowDiagonals } = chordConfig(ctx);

  if (state.pendingChord !== null) {
    effects.push({ type: "cancelChord", timerId: state.pendingChord.timerId });
  }

  // Toggle mode: every deliberate cardinal press selects its direction (never
  // swallowed by an older still-held opposite arrow), while perpendicular
  // arrows still chord into diagonals when arrowDiagonals is enabled.
  if (!ctx.holdToMove) {
    if (!allowDiagonals) {
      if (state.pendingChord !== null && state.pendingChord.runId === ctx.runId) {
        effects.push({
          type: "direction",
          dir: state.pendingChord.direction,
          runId: state.pendingChord.runId,
        });
      }
      effects.push({ type: "direction", dir: classified.direction, runId: ctx.runId });
      return {
        handled: true,
        effects,
        state: {
          ...state,
          heldArrows: nextHeldArrows,
          pendingChord: null,
          pendingTapRelease: null,
          deliveredDir: classified.direction,
          deliveredRunId: ctx.runId,
          nextPressOrder: order + 1,
        },
      };
    }

    // If a chord was pending and the new arrow is perpendicular to it, combine
    // the pair immediately into a diagonal even if an older opposite key lingers.
    // If opposite, flush the pending arrow first so both presses stay distinct.
    let flushedPending: PendingChord | null = null;
    if (state.pendingChord !== null) {
      const pairDir = resolveArrowDirection(
        [
          { arrow: state.pendingChord.arrow, order: order - 1 },
          { arrow: classified.arrow, order },
        ],
        true,
      );
      if (pairDir !== 0) {
        effects.push({ type: "direction", dir: pairDir, runId: ctx.runId });
        return {
          handled: true,
          effects,
          state: {
            ...state,
            heldArrows: nextHeldArrows,
            pendingChord: null,
            pendingTapRelease: null,
            deliveredDir: pairDir,
            deliveredRunId: ctx.runId,
            nextPressOrder: order + 1,
          },
        };
      }
      if (state.pendingChord.runId === ctx.runId) {
        effects.push({
          type: "direction",
          dir: state.pendingChord.direction,
          runId: state.pendingChord.runId,
        });
        flushedPending = state.pendingChord;
      }
    }

    const resolvedDir = resolveArrowDirection(nextHeldArrows, true);
    // Start a chord window on a single arrow or when an opposite press replaces
    // the older axis in toggle mode.
    if (windowMs > 0 && (nextHeldArrows.length === 1 || resolvedDir === 0)) {
      const timerId = state.nextTimerId;
      effects.push({ type: "scheduleChord", timerId, delayMs: windowMs });
      return {
        handled: true,
        effects,
        state: {
          ...state,
          heldArrows: nextHeldArrows,
          pendingChord: {
            timerId,
            arrow: classified.arrow,
            direction: classified.direction,
            runId: ctx.runId,
          },
          pendingTapRelease: null,
          deliveredDir: flushedPending ? flushedPending.direction : state.deliveredDir,
          deliveredRunId: flushedPending ? flushedPending.runId : state.deliveredRunId,
          nextPressOrder: order + 1,
          nextTimerId: timerId + 1,
        },
      };
    }

    const nextDir = resolvedDir === 0 ? classified.direction : resolvedDir;
    effects.push({ type: "direction", dir: nextDir, runId: ctx.runId });
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldArrows: nextHeldArrows,
        pendingChord: null,
        pendingTapRelease: null,
        deliveredDir: nextDir,
        deliveredRunId: ctx.runId,
        nextPressOrder: order + 1,
      },
    };
  }

  // holdToMove mode.
  const nextDir = resolveArrowDirection(nextHeldArrows, allowDiagonals);

  // Opposite arrows cancel all axes cleanly in holdToMove.
  if (nextDir === 0) {
    let deliveredDir = state.deliveredDir;
    let deliveredRunId = state.deliveredRunId;
    if (deliveredRunId !== null) {
      effects.push({ type: "release", runId: deliveredRunId });
      deliveredDir = 0;
      deliveredRunId = null;
    }
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldArrows: nextHeldArrows,
        pendingChord: null,
        pendingTapRelease: null,
        flushedCycle: null,
        deliveredDir,
        deliveredRunId,
        nextPressOrder: order + 1,
      },
    };
  }

  // Single physical arrow with an active diagonal chord window waits briefly
  // for a perpendicular arrow before dispatching.
  if (allowDiagonals && windowMs > 0 && nextHeldArrows.length === 1) {
    const timerId = state.nextTimerId;
    effects.push({ type: "scheduleChord", timerId, delayMs: windowMs });
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldArrows: nextHeldArrows,
        pendingChord: {
          timerId,
          arrow: classified.arrow,
          direction: nextDir,
          runId: ctx.runId,
        },
        pendingTapRelease: null,
        flushedCycle: null,
        nextPressOrder: order + 1,
        nextTimerId: timerId + 1,
      },
    };
  }

  if (!sameDeliveredHoldHeading(state, ctx, nextDir, ctx.runId)) {
    effects.push({ type: "direction", dir: nextDir, runId: ctx.runId });
  }
  return {
    handled: true,
    effects,
    state: {
      ...state,
      heldArrows: nextHeldArrows,
      pendingChord: null,
      pendingTapRelease: null,
      flushedCycle: null,
      deliveredDir: nextDir,
      deliveredRunId: ctx.runId,
      nextPressOrder: order + 1,
    },
  };
}

export function movementKeyUp(
  state: MovementChordState,
  event: MovementKeyEvent,
  ctx: MovementContext,
): MovementTransition {
  const id = movementKeyUpId(event);
  const arrowIndex = isPhysicalArrowKey(id)
    ? state.heldArrows.findIndex((entry) => entry.arrow === id)
    : -1;
  const directIndex =
    arrowIndex === -1 ? state.heldDirect.findIndex((entry) => entry.id === id) : -1;

  if (arrowIndex === -1 && directIndex === -1) {
    return { state, handled: false, effects: [] };
  }

  const nextHeldArrows =
    arrowIndex !== -1 ? state.heldArrows.filter((_, i) => i !== arrowIndex) : state.heldArrows;
  const nextHeldDirect =
    directIndex !== -1 ? state.heldDirect.filter((_, i) => i !== directIndex) : state.heldDirect;

  const nextActiveSource = latestActiveSource(nextHeldArrows, nextHeldDirect);

  const effects: MovementEffect[] = [];
  let pendingChord = state.pendingChord;

  // Quick single-arrow tap released before its chord window elapsed.
  if (arrowIndex !== -1 && pendingChord !== null && pendingChord.arrow === id) {
    const flushed = pendingChord;
    pendingChord = null;
    effects.push({ type: "cancelChord", timerId: flushed.timerId });
    if (!ctx.holdToMove) {
      // In toggle mode, always deliver the deliberate arrow tap even if a
      // direct key (e.g. Numpad9) or another arrow is still held.
      effects.push({ type: "direction", dir: flushed.direction, runId: flushed.runId });
      const noneHeld = nextActiveSource === null;
      return {
        handled: true,
        effects,
        state: {
          ...state,
          heldArrows: nextHeldArrows,
          heldDirect: nextHeldDirect,
          pendingChord: null,
          deliveredDir: noneHeld ? 0 : flushed.direction,
          deliveredRunId: noneHeld ? null : flushed.runId,
        },
      };
    }
    if (nextHeldArrows.length === 0 && nextHeldDirect.length === 0) {
      // In holdToMove, send the direction now and hold release until at least
      // one engine cycle completes (with a fallback timer if paused/stalled).
      if (!sameDeliveredHoldHeading(state, ctx, flushed.direction, flushed.runId)) {
        effects.push({ type: "direction", dir: flushed.direction, runId: flushed.runId });
      }
      const releaseTimerId = state.nextTimerId;
      effects.push({
        type: "scheduleTapRelease",
        timerId: releaseTimerId,
        delayMs: QUICK_TAP_RELEASE_MS,
      });
      return {
        handled: true,
        effects,
        state: {
          ...state,
          heldArrows: [],
          heldDirect: [],
          pendingChord: null,
          pendingTapRelease: {
            timerId: releaseTimerId,
            runId: flushed.runId,
            armedCycle: ctx.cycle ?? 0,
          },
          deliveredDir: flushed.direction,
          deliveredRunId: flushed.runId,
          nextTimerId: releaseTimerId + 1,
        },
      };
    }
  }

  // If a pending arrow chord is still running while an unrelated key was
  // released, leave the pending chord undisturbed.
  if (pendingChord !== null) {
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldArrows: nextHeldArrows,
        heldDirect: nextHeldDirect,
        pendingChord,
      },
    };
  }

  if (!ctx.holdToMove) {
    const noneHeld = nextActiveSource === null;
    return {
      handled: true,
      effects,
      state: {
        ...state,
        heldArrows: nextHeldArrows,
        heldDirect: nextHeldDirect,
        pendingChord: null,
        deliveredDir: noneHeld ? 0 : state.deliveredDir,
        deliveredRunId: noneHeld ? null : state.deliveredRunId,
      },
    };
  }

  // holdToMove mode: restore the most recently pressed remaining key, or release.
  const { allowDiagonals } = chordConfig(ctx);
  const nextDir =
    nextActiveSource === "direct"
      ? nextHeldDirect[nextHeldDirect.length - 1]!.direction
      : nextActiveSource === "arrow"
        ? resolveArrowDirection(nextHeldArrows, allowDiagonals)
        : 0;

  let deliveredDir = state.deliveredDir;
  let deliveredRunId = state.deliveredRunId;
  let flushedCycle = state.flushedCycle;

  if (nextDir === 0) {
    if (deliveredRunId !== null) {
      if (
        flushedCycle !== null &&
        deliveredRunId === ctx.runId &&
        (ctx.cycle ?? 0) <= flushedCycle
      ) {
        const releaseTimerId = state.nextTimerId;
        effects.push({
          type: "scheduleTapRelease",
          timerId: releaseTimerId,
          delayMs: QUICK_TAP_RELEASE_MS,
        });
        return {
          handled: true,
          effects,
          state: {
            ...state,
            heldArrows: nextHeldArrows,
            heldDirect: nextHeldDirect,
            pendingChord: null,
            pendingTapRelease: {
              timerId: releaseTimerId,
              runId: deliveredRunId,
              armedCycle: flushedCycle,
            },
            flushedCycle: null,
            nextTimerId: releaseTimerId + 1,
          },
        };
      }
      effects.push({ type: "release", runId: deliveredRunId });
      deliveredDir = 0;
      deliveredRunId = null;
      flushedCycle = null;
    }
  } else if (nextDir !== deliveredDir) {
    effects.push({ type: "direction", dir: nextDir, runId: ctx.runId });
    deliveredDir = nextDir;
    deliveredRunId = ctx.runId;
    flushedCycle = null;
  }

  return {
    handled: true,
    effects,
    state: {
      ...state,
      heldArrows: nextHeldArrows,
      heldDirect: nextHeldDirect,
      pendingChord: null,
      flushedCycle,
      deliveredDir,
      deliveredRunId,
    },
  };
}

export function movementChordTimeout(
  state: MovementChordState,
  timerId: number,
  ctx: MovementContext,
): MovementTransition {
  const pending = state.pendingChord;
  if (pending === null || pending.timerId !== timerId) {
    return { state, handled: false, effects: [] };
  }
  if (pending.runId !== ctx.runId) {
    return {
      handled: false,
      effects: [],
      state: { ...state, pendingChord: null },
    };
  }
  const effects: MovementEffect[] = [];
  const emitted = !sameDeliveredHoldHeading(state, ctx, pending.direction, pending.runId);
  if (emitted) {
    effects.push({ type: "direction", dir: pending.direction, runId: pending.runId });
  }
  return {
    handled: true,
    effects,
    state: {
      ...state,
      pendingChord: null,
      flushedCycle: emitted && ctx.holdToMove ? (ctx.cycle ?? 0) : null,
      deliveredDir: pending.direction,
      deliveredRunId: pending.runId,
    },
  };
}

/**
 * Send a waiting arrow now before a non-movement key is delivered, cancelling
 * its chord timer while keeping runId fencing intact.
 */
export function movementFlushPending(
  state: MovementChordState,
  ctx: MovementContext,
): MovementTransition {
  const pending = state.pendingChord;
  if (pending === null) {
    return { state, handled: false, effects: [] };
  }
  const effects: MovementEffect[] = [{ type: "cancelChord", timerId: pending.timerId }];
  if (pending.runId !== ctx.runId) {
    return {
      handled: false,
      effects,
      state: { ...state, pendingChord: null },
    };
  }
  const emitted = !sameDeliveredHoldHeading(state, ctx, pending.direction, pending.runId);
  if (emitted) {
    effects.push({ type: "direction", dir: pending.direction, runId: pending.runId });
  }
  return {
    handled: true,
    effects,
    state: {
      ...state,
      pendingChord: null,
      flushedCycle: emitted && ctx.holdToMove ? (ctx.cycle ?? 0) : null,
      deliveredDir: pending.direction,
      deliveredRunId: pending.runId,
    },
  };
}

/**
 * Release a quick hold.key tap as soon as the interpreter has completed at
 * least one cycle since the tap's direction was dispatched.
 */
export function movementEngineCycle(
  state: MovementChordState,
  cycle: number,
  ctx: Pick<MovementContext, "holdToMove" | "runId">,
): MovementTransition {
  const pending = state.pendingTapRelease;
  if (pending === null || cycle <= pending.armedCycle) {
    return { state, handled: false, effects: [] };
  }
  if (pending.runId !== ctx.runId) {
    return {
      handled: false,
      effects: [{ type: "cancelTapRelease", timerId: pending.timerId }],
      state: { ...state, pendingTapRelease: null },
    };
  }
  const effects: MovementEffect[] = [{ type: "cancelTapRelease", timerId: pending.timerId }];
  if (ctx.holdToMove && state.deliveredRunId === pending.runId) {
    effects.push({ type: "release", runId: pending.runId });
  }
  return {
    handled: true,
    effects,
    state: {
      ...state,
      pendingTapRelease: null,
      deliveredDir: 0,
      deliveredRunId: null,
    },
  };
}

export function movementTapReleaseTimeout(
  state: MovementChordState,
  timerId: number,
  ctx: Pick<MovementContext, "holdToMove" | "runId">,
): MovementTransition {
  const pending = state.pendingTapRelease;
  if (pending === null || pending.timerId !== timerId) {
    return { state, handled: false, effects: [] };
  }
  if (pending.runId !== ctx.runId) {
    return {
      handled: false,
      effects: [],
      state: { ...state, pendingTapRelease: null },
    };
  }
  const effects: MovementEffect[] =
    ctx.holdToMove && state.deliveredRunId === pending.runId
      ? [{ type: "release", runId: pending.runId }]
      : [];
  return {
    handled: true,
    effects,
    state: {
      ...state,
      pendingTapRelease: null,
      deliveredDir: 0,
      deliveredRunId: null,
    },
  };
}

export function movementLoseOwnership(
  state: MovementChordState,
  ctx: Pick<MovementContext, "holdToMove">,
): MovementTransition {
  const effects: MovementEffect[] = [];
  if (state.pendingChord !== null) {
    effects.push({ type: "cancelChord", timerId: state.pendingChord.timerId });
  }
  if (state.pendingTapRelease !== null) {
    effects.push({ type: "cancelTapRelease", timerId: state.pendingTapRelease.timerId });
  }
  if (ctx.holdToMove && state.deliveredRunId !== null) {
    effects.push({ type: "release", runId: state.deliveredRunId });
  }
  const changed =
    state.heldArrows.length > 0 ||
    state.heldDirect.length > 0 ||
    state.pendingChord !== null ||
    state.pendingTapRelease !== null ||
    state.flushedCycle !== null ||
    state.deliveredRunId !== null ||
    state.deliveredDir !== 0;
  return {
    handled: changed,
    effects,
    state: changed
      ? {
          ...state,
          heldArrows: [],
          heldDirect: [],
          pendingChord: null,
          pendingTapRelease: null,
          flushedCycle: null,
          deliveredDir: 0,
          deliveredRunId: null,
        }
      : state,
  };
}

interface MovementDriverOptions {
  /** True only while the live run owns keyboard movement (excludes walkthrough and historyView loading/active). */
  readonly isRunActive: () => boolean;
  /** True while the underlying engine phase is running (still able to receive an owed handoff release). */
  readonly isRunning: () => boolean;
  readonly isHoldToMove: () => boolean;
  readonly chordWindowMs: () => number;
  /** Current interpreter cycle count (used to keep quick hold.key taps active for at least one cycle). */
  readonly getCycle?: () => number;
  readonly sendDirection: (dir: number) => void;
  readonly setTimer?: (callback: () => void, delayMs: number) => number;
  readonly clearTimer?: (handle: number) => void;
}

/**
 * Stateful adapter wiring `movementChordMachine` to timer scheduling, cycle
 * advances, and live run handoff (walkthrough, historyView loading/active,
 * ownership loss).
 */
export function createMovementDriver(options: MovementDriverOptions) {
  const setTimer = options.setTimer ?? ((cb, ms) => Number(globalThis.setTimeout(cb, ms)));
  const clearTimer = options.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  const getCycle = options.getCycle ?? (() => 0);

  let state = createMovementChordState();
  let runId = 1;
  let wasRunActive = options.isRunActive();
  let chordTimer: { id: number; handle: number } | null = null;
  let tapReleaseTimer: { id: number; handle: number } | null = null;

  function clearChordTimer(timerId?: number): void {
    if (chordTimer === null) return;
    if (timerId !== undefined && chordTimer.id !== timerId) return;
    clearTimer(chordTimer.handle);
    chordTimer = null;
  }

  function clearTapReleaseTimer(timerId?: number): void {
    if (tapReleaseTimer === null) return;
    if (timerId !== undefined && tapReleaseTimer.id !== timerId) return;
    clearTimer(tapReleaseTimer.handle);
    tapReleaseTimer = null;
  }

  function context(): MovementContext {
    return {
      holdToMove: options.isHoldToMove(),
      runId,
      chordWindowMs: options.chordWindowMs(),
      cycle: getCycle(),
    };
  }

  function applyEffects(
    effects: readonly MovementEffect[],
    delivery: {
      readonly allowDirection: boolean;
      readonly allowRelease: boolean;
      readonly expectedRunId: number;
    },
  ): void {
    for (const effect of effects) {
      if (effect.type === "cancelChord") {
        clearChordTimer(effect.timerId);
      } else if (effect.type === "cancelTapRelease") {
        clearTapReleaseTimer(effect.timerId);
      } else if (effect.type === "scheduleChord") {
        clearChordTimer();
        const timerId = effect.timerId;
        const handle = setTimer(() => {
          if (chordTimer?.id === timerId) chordTimer = null;
          if (!options.isRunActive()) return;
          const next = movementChordTimeout(state, timerId, context());
          state = next.state;
          applyEffects(next.effects, {
            allowDirection: options.isRunActive(),
            allowRelease: options.isRunActive(),
            expectedRunId: runId,
          });
        }, effect.delayMs);
        chordTimer = { id: timerId, handle };
      } else if (effect.type === "scheduleTapRelease") {
        clearTapReleaseTimer();
        const timerId = effect.timerId;
        const handle = setTimer(() => {
          if (tapReleaseTimer?.id === timerId) tapReleaseTimer = null;
          if (!options.isRunActive()) return;
          const next = movementTapReleaseTimeout(state, timerId, context());
          state = next.state;
          applyEffects(next.effects, {
            allowDirection: false,
            allowRelease: options.isRunActive(),
            expectedRunId: runId,
          });
        }, effect.delayMs);
        tapReleaseTimer = { id: timerId, handle };
      } else if (effect.type === "direction") {
        if (delivery.allowDirection && effect.runId === delivery.expectedRunId) {
          options.sendDirection(effect.dir);
        }
      } else if (effect.type === "release") {
        if (delivery.allowRelease && effect.runId === delivery.expectedRunId) {
          options.sendDirection(0);
        }
      }
    }
  }

  function keyDown(ev: MovementKeyEvent): boolean {
    if (!options.isRunActive()) return false;
    const next = movementKeyDown(state, ev, context());
    state = next.state;
    if (!next.handled) return false;
    applyEffects(next.effects, {
      allowDirection: true,
      allowRelease: true,
      expectedRunId: runId,
    });
    return true;
  }

  function keyUp(ev: MovementKeyEvent): boolean {
    const next = movementKeyUp(state, ev, context());
    state = next.state;
    if (!next.handled) return false;
    const active = options.isRunActive();
    applyEffects(next.effects, {
      allowDirection: active,
      allowRelease: active,
      expectedRunId: runId,
    });
    return true;
  }

  function flushPending(): void {
    if (state.pendingChord === null || !options.isRunActive()) return;
    const next = movementFlushPending(state, context());
    state = next.state;
    if (next.effects.length === 0) return;
    applyEffects(next.effects, {
      allowDirection: options.isRunActive(),
      allowRelease: false,
      expectedRunId: runId,
    });
  }

  function notifyCycle(cycle: number): void {
    if (state.pendingTapRelease === null || !options.isRunActive()) return;
    const next = movementEngineCycle(state, cycle, context());
    state = next.state;
    if (next.effects.length === 0) return;
    applyEffects(next.effects, {
      allowDirection: false,
      allowRelease: options.isRunActive(),
      expectedRunId: runId,
    });
  }

  function loseOwnership(): void {
    const next = movementLoseOwnership(state, { holdToMove: options.isHoldToMove() });
    state = next.state;
    applyEffects(next.effects, {
      allowDirection: false,
      allowRelease: options.isRunActive(),
      expectedRunId: runId,
    });
  }

  /**
   * Synchronize run activation transitions (walkthrough, historyView loading or
   * active, phase changes). When leaving an active live run while the engine is
   * still running, deliver any owed hold.key release to the originating run
   * before advancing `runId`.
   */
  function syncRunActive(active: boolean): void {
    if (active === wasRunActive) return;
    if (!active && wasRunActive) {
      const originatingRunId = runId;
      const next = movementLoseOwnership(state, { holdToMove: options.isHoldToMove() });
      state = next.state;
      applyEffects(next.effects, {
        allowDirection: false,
        allowRelease: options.isRunning(),
        expectedRunId: originatingRunId,
      });
    }
    wasRunActive = active;
    runId += 1;
  }

  function dispose(): void {
    loseOwnership();
    clearChordTimer();
    clearTapReleaseTimer();
  }

  return { keyDown, keyUp, flushPending, notifyCycle, loseOwnership, syncRunActive, dispose };
}
