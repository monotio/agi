/**
 * Pure state machine for an AudioContext owner's lifecycle.
 *
 * Tracks three independent dimensions:
 * 1. Observed AudioContext state (including WebKit's "interrupted").
 * 2. Pending Web Audio transition (with monotonic opId to fence stale completions).
 * 3. Pause ownership (ambient pause channel + named owners), mute and active output.
 *
 * Ordinary duplicate requests coalesce while a transition is in flight, except
 * that a trusted user gesture may retry a still-blocked/unresolved resume
 * (iOS Safari leaves non-gesture resume() promises pending until a trusted tap).
 */

export type ObservedAudioContextState =
  "uninitialized" | "suspended" | "running" | "interrupted" | "closed";

export type AttachedAudioContextState = Exclude<ObservedAudioContextState, "uninitialized">;

type PendingAudioOperation = "none" | "resuming" | "suspending";

export interface AudioContextMachineState {
  readonly contextState: ObservedAudioContextState;
  readonly pending: PendingAudioOperation;
  readonly pendingId: number;
  readonly pendingFromGesture: boolean;
  readonly nonGestureResumeBlocked: boolean;
  readonly nextOpId: number;
  readonly pausedAmbient: boolean;
  readonly pauseOwners: readonly string[];
  readonly muted: boolean;
  readonly outputActive: boolean;
  readonly requested: boolean;
  readonly closed: boolean;
}

export type AudioContextMachineEvent =
  | {
      readonly type: "contextAttached";
      readonly contextState: AttachedAudioContextState;
      readonly pendingGestureResume?: boolean;
      readonly fromGesture?: boolean;
    }
  | { readonly type: "stateChanged"; readonly contextState: AttachedAudioContextState }
  | { readonly type: "setPaused"; readonly paused: boolean }
  | { readonly type: "setPauseOwner"; readonly owner: string; readonly paused: boolean }
  | { readonly type: "setMuted"; readonly muted: boolean }
  | { readonly type: "setOutputActive"; readonly active: boolean }
  | { readonly type: "requestUnlock"; readonly trustedGesture: boolean }
  | {
      readonly type: "operationSettled";
      readonly opId: number;
      readonly ok: boolean;
      readonly contextState: AttachedAudioContextState;
    }
  | { readonly type: "close" };

export type AudioContextMachineEffect =
  | { readonly type: "syncGain"; readonly silent: boolean }
  | { readonly type: "suspend"; readonly opId: number }
  | { readonly type: "resume"; readonly opId: number }
  | { readonly type: "syncAudioSession"; readonly eligible: boolean };

export interface AudioContextMachineStep {
  readonly state: AudioContextMachineState;
  readonly effects: readonly AudioContextMachineEffect[];
}

export function createAudioContextMachineState(options?: {
  readonly muted?: boolean;
  readonly pausedAmbient?: boolean;
}): AudioContextMachineState {
  return {
    contextState: "uninitialized",
    pending: "none",
    pendingId: 0,
    pendingFromGesture: false,
    nonGestureResumeBlocked: false,
    nextOpId: 1,
    pausedAmbient: options?.pausedAmbient ?? false,
    pauseOwners: [],
    muted: options?.muted ?? false,
    outputActive: false,
    requested: false,
    closed: false,
  };
}

/** Normalize a raw Web Audio AudioContext.state string (including WebKit "interrupted"). */
export function normalizeAudioContextState(state: string | undefined): AttachedAudioContextState {
  if (state === "running" || state === "suspended" || state === "interrupted" || state === "closed")
    return state;
  return "suspended";
}

/** True while any pause channel (ambient or named owner) holds a freeze. */
export function isAudioPaused(state: AudioContextMachineState): boolean {
  return state.pausedAmbient || state.pauseOwners.length > 0;
}

/** True when the master gain must be silenced (closed, muted, or paused). */
export function shouldSilenceMasterGain(state: AudioContextMachineState): boolean {
  return state.closed || state.muted || isAudioPaused(state);
}

/** True when this owner has eligible running, unmuted, unpaused output needing playback audioSession. */
export function isAudioSessionEligible(state: AudioContextMachineState): boolean {
  return (
    !state.closed &&
    !state.muted &&
    !isAudioPaused(state) &&
    state.contextState === "running" &&
    state.outputActive
  );
}

/**
 * True when audio has been requested/attached, the context is blocked by autoplay
 * or an OS interruption ("suspended" or "interrupted"), and neither pause, mute
 * nor close suppresses playback.
 */
export function isAudioLocked(state: AudioContextMachineState): boolean {
  return (
    !state.closed &&
    !state.muted &&
    !isAudioPaused(state) &&
    state.requested &&
    (state.contextState === "suspended" || state.contextState === "interrupted")
  );
}

function startSuspend(
  state: AudioContextMachineState,
  effects: AudioContextMachineEffect[],
): AudioContextMachineState {
  const opId = state.nextOpId;
  effects.push({ type: "suspend", opId });
  return {
    ...state,
    pending: "suspending",
    pendingId: opId,
    pendingFromGesture: false,
    nextOpId: opId + 1,
  };
}

function startResume(
  state: AudioContextMachineState,
  fromGesture: boolean,
  effects: AudioContextMachineEffect[],
): AudioContextMachineState {
  const opId = state.nextOpId;
  effects.push({ type: "resume", opId });
  return {
    ...state,
    pending: "resuming",
    pendingId: opId,
    pendingFromGesture: fromGesture,
    nonGestureResumeBlocked: false,
    requested: true,
    nextOpId: opId + 1,
  };
}

function emitDerivedEffects(
  previous: AudioContextMachineState,
  next: AudioContextMachineState,
  effects: AudioContextMachineEffect[],
  forceGainSync = false,
): void {
  const silent = shouldSilenceMasterGain(next);
  if (forceGainSync || shouldSilenceMasterGain(previous) !== silent)
    effects.push({ type: "syncGain", silent });
  const eligible = isAudioSessionEligible(next);
  if (isAudioSessionEligible(previous) !== eligible)
    effects.push({ type: "syncAudioSession", eligible });
}

export function stepAudioContextMachine(
  state: AudioContextMachineState,
  event: AudioContextMachineEvent,
): AudioContextMachineStep {
  if (state.closed) return { state, effects: [] };
  const effects: AudioContextMachineEffect[] = [];

  if (event.type === "close") {
    const next: AudioContextMachineState = {
      ...state,
      contextState: "closed",
      pending: "none",
      pendingId: 0,
      pendingFromGesture: false,
      nonGestureResumeBlocked: false,
      pausedAmbient: false,
      pauseOwners: [],
      outputActive: false,
      closed: true,
    };
    emitDerivedEffects(state, next, effects);
    return { state: next, effects };
  }

  if (event.type === "contextAttached") {
    let next: AudioContextMachineState = {
      ...state,
      contextState: event.contextState,
      requested: true,
    };
    if (event.contextState === "closed") {
      next = {
        ...next,
        pending: "none",
        pendingId: 0,
        pendingFromGesture: false,
      };
      emitDerivedEffects(state, next, effects, true);
      return { state: next, effects };
    }
    emitDerivedEffects(state, next, effects, true);
    if (
      event.pendingGestureResume &&
      (event.contextState === "suspended" || event.contextState === "interrupted")
    ) {
      const opId = next.nextOpId;
      next = {
        ...next,
        pending: "resuming",
        pendingId: opId,
        pendingFromGesture: true,
        nonGestureResumeBlocked: false,
        nextOpId: opId + 1,
      };
      return { state: next, effects };
    }
    if (isAudioPaused(next)) {
      if (next.contextState === "running" && next.pending !== "suspending")
        next = startSuspend(next, effects);
    } else if (event.fromGesture) {
      if (
        (next.contextState === "suspended" || next.contextState === "interrupted") &&
        next.pending === "none"
      ) {
        next = startResume(next, true, effects);
      }
    } else if (
      next.contextState === "suspended" &&
      next.pending === "none" &&
      !next.nonGestureResumeBlocked
    ) {
      next = startResume(next, false, effects);
    }
    return { state: next, effects };
  }

  if (event.type === "stateChanged") {
    let next: AudioContextMachineState = {
      ...state,
      contextState: event.contextState,
    };
    if (event.contextState === "closed") {
      next = {
        ...next,
        pending: "none",
        pendingId: 0,
        pendingFromGesture: false,
      };
      emitDerivedEffects(state, next, effects);
      return { state: next, effects };
    }
    if (event.contextState === "running") {
      next = { ...next, nonGestureResumeBlocked: false };
      if (isAudioPaused(next)) {
        // Spontaneous running under a held pause: defensively enforce silence
        // and immediately re-suspend, even if a stale resume was unresolved.
        emitDerivedEffects(state, next, effects, true);
        if (next.pending !== "suspending") next = startSuspend(next, effects);
        return { state: next, effects };
      }
      if (next.pending === "resuming") {
        next = {
          ...next,
          pending: "none",
          pendingId: 0,
          pendingFromGesture: false,
        };
      }
      emitDerivedEffects(state, next, effects);
      return { state: next, effects };
    }
    if (event.contextState === "suspended") {
      if (next.pending === "suspending") {
        next = {
          ...next,
          pending: "none",
          pendingId: 0,
          pendingFromGesture: false,
        };
        emitDerivedEffects(state, next, effects);
        if (!isAudioPaused(next)) next = startResume(next, false, effects);
        return { state: next, effects };
      }
      emitDerivedEffects(state, next, effects);
      return { state: next, effects };
    }
    // event.contextState === "interrupted": preserve any pending suspend/resume op
    // so a pending suspend settlement can still reconcile an owed resume.
    emitDerivedEffects(state, next, effects);
    return { state: next, effects };
  }

  if (event.type === "setPaused" || event.type === "setPauseOwner") {
    const wasPaused = isAudioPaused(state);
    let next: AudioContextMachineState;
    if (event.type === "setPaused") {
      next = { ...state, pausedAmbient: event.paused };
    } else {
      const hasOwner = state.pauseOwners.includes(event.owner);
      const pauseOwners = event.paused
        ? hasOwner
          ? state.pauseOwners
          : [...state.pauseOwners, event.owner]
        : hasOwner
          ? state.pauseOwners.filter((item) => item !== event.owner)
          : state.pauseOwners;
      next = { ...state, pauseOwners };
    }
    const nowPaused = isAudioPaused(next);
    if (wasPaused && !nowPaused) next = { ...next, nonGestureResumeBlocked: false };
    emitDerivedEffects(state, next, effects);
    if (nowPaused) {
      if (next.contextState === "running" && next.pending !== "suspending")
        next = startSuspend(next, effects);
    } else if (
      (next.contextState === "suspended" || next.contextState === "interrupted") &&
      next.pending === "none"
    ) {
      next = startResume(next, false, effects);
    }
    return { state: next, effects };
  }

  if (event.type === "setMuted") {
    const next: AudioContextMachineState = { ...state, muted: event.muted };
    emitDerivedEffects(state, next, effects);
    return { state: next, effects };
  }

  if (event.type === "setOutputActive") {
    const next: AudioContextMachineState = {
      ...state,
      outputActive: event.active,
      requested: state.requested || event.active,
    };
    emitDerivedEffects(state, next, effects);
    return { state: next, effects };
  }

  if (event.type === "requestUnlock") {
    let next: AudioContextMachineState = { ...state, requested: true };
    if (isAudioPaused(next)) {
      if (next.contextState === "running" && next.pending !== "suspending")
        next = startSuspend(next, effects);
      return { state: next, effects };
    }
    if (next.contextState !== "suspended" && next.contextState !== "interrupted")
      return { state: next, effects };
    if (event.trustedGesture) {
      next = { ...next, nonGestureResumeBlocked: false };
      if (next.pending === "none" || next.pending === "resuming")
        next = startResume(next, true, effects);
      return { state: next, effects };
    }
    if (
      next.contextState === "suspended" &&
      next.pending === "none" &&
      !next.nonGestureResumeBlocked
    ) {
      next = startResume(next, false, effects);
    }
    return { state: next, effects };
  }

  // event.type === "operationSettled"
  if (state.pending === "none" || event.opId !== state.pendingId) return { state, effects: [] };
  const wasPending = state.pending;
  const wasFromGesture = state.pendingFromGesture;
  let next: AudioContextMachineState = {
    ...state,
    contextState: event.contextState,
    pending: "none",
    pendingId: 0,
    pendingFromGesture: false,
    nonGestureResumeBlocked:
      event.contextState === "running"
        ? false
        : wasPending === "resuming" && !event.ok && !wasFromGesture
          ? true
          : state.nonGestureResumeBlocked,
  };
  emitDerivedEffects(state, next, effects);
  if (event.contextState === "closed") return { state: next, effects };
  if (isAudioPaused(next)) {
    if (event.contextState === "running" && !(wasPending === "suspending" && !event.ok))
      next = startSuspend(next, effects);
  } else if (
    wasPending === "suspending" &&
    (event.contextState === "suspended" || event.contextState === "interrupted")
  ) {
    next = startResume(next, false, effects);
  }
  return { state: next, effects };
}
