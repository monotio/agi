/**
 * Pure state machine for the active project session lifecycle, Play/Create mode
 * transitions, and conversation-scoped opening/transition coordination.
 *
 * Every session opening is fenced by a monotonic `epoch`, and every mode change
 * is fenced by a monotonic `modeEpoch`. Stale completions or rejections from a
 * superseded epoch are dropped cleanly, and any session that resolves after its
 * epoch was superseded is disposed via an explicit effect.
 */

export type ProjectMode = "play" | "create";

export interface DisposableProjectSession {
  readonly runToken: string;
  readonly closed: boolean;
  dispose(): void;
}

type SessionLifecycleState<TSession extends DisposableProjectSession = DisposableProjectSession> =
  | { readonly phase: "idle"; readonly epoch: number }
  | {
      readonly phase: "opening";
      readonly epoch: number;
      readonly runToken: string;
      readonly task: Promise<void>;
      readonly previousSession: { readonly session: TSession; readonly epoch: number } | null;
    }
  | {
      readonly phase: "open";
      readonly epoch: number;
      readonly session: TSession;
    }
  | {
      readonly phase: "failed";
      readonly epoch: number;
      readonly runToken: string;
      readonly error: unknown;
    };

interface ConversationTransitionRecord<TGame = unknown, TWorker = unknown> {
  readonly game: TGame;
  readonly worker: TWorker | null;
  readonly modeEpoch: number;
  readonly task: Promise<boolean>;
  readonly retire: () => void;
}

interface CompletedConversationTransition<TGame = unknown, TWorker = unknown> {
  readonly modeEpoch: number;
  readonly game: TGame;
  readonly worker: TWorker | null;
}

interface ConversationProjectOpeningRecord<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
> {
  readonly game: TGame;
  readonly worker: TWorker | null;
  readonly task: Promise<TSession | null>;
}

export interface SessionModeState<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
> {
  readonly mode: ProjectMode;
  readonly modeEpoch: number;
  readonly nextSessionEpoch: number;
  readonly session: SessionLifecycleState<TSession>;
  readonly conversationTransition: ConversationTransitionRecord<TGame, TWorker> | undefined;
  readonly lastCompletedTransition: CompletedConversationTransition<TGame, TWorker> | undefined;
  readonly conversationProjectOpening:
    ConversationProjectOpeningRecord<TSession, TGame, TWorker> | undefined;
}

export type SessionModeEvent<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
> =
  | { readonly type: "beginSessionOpen"; readonly runToken: string; readonly task: Promise<void> }
  | { readonly type: "releasePreviousSession"; readonly epoch: number }
  | { readonly type: "resolveSessionOpen"; readonly epoch: number; readonly session: TSession }
  | { readonly type: "failSessionOpen"; readonly epoch: number; readonly error: unknown }
  | { readonly type: "abortSessionOpen"; readonly epoch: number }
  | { readonly type: "resetSession" }
  | { readonly type: "closeProject" }
  | { readonly type: "beginModeChange" }
  | { readonly type: "commitMode"; readonly modeEpoch: number; readonly mode: ProjectMode }
  | { readonly type: "rollbackMode"; readonly modeEpoch: number; readonly mode: ProjectMode }
  | {
      readonly type: "startConversationTransition";
      readonly game: TGame;
      readonly worker: TWorker | null;
      readonly modeEpoch: number;
      readonly task: Promise<boolean>;
      readonly retire: () => void;
    }
  | {
      readonly type: "rebindConversationTransitionGame";
      readonly fromGame: TGame;
      readonly toGame: TGame;
      readonly worker: TWorker | null;
    }
  | { readonly type: "finishConversationTransition"; readonly modeEpoch: number }
  | { readonly type: "retireConversationTransition" }
  | {
      readonly type: "startConversationProjectOpening";
      readonly game: TGame;
      readonly worker: TWorker | null;
      readonly task: Promise<TSession | null>;
    }
  | {
      readonly type: "finishConversationProjectOpening";
      readonly task: Promise<TSession | null>;
    };

type SessionModeEffect<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
> =
  | { readonly type: "disposeSession"; readonly session: TSession }
  | {
      readonly type: "retireConversationTransition";
      readonly transition: ConversationTransitionRecord<TGame, TWorker>;
    };

export interface SessionModeStep<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
> {
  readonly state: SessionModeState<TSession, TGame, TWorker>;
  readonly effects: readonly SessionModeEffect<TSession, TGame, TWorker>[];
}

export function createSessionModeState<
  TSession extends DisposableProjectSession = DisposableProjectSession,
  TGame = unknown,
  TWorker = unknown,
>(initialMode: ProjectMode = "play"): SessionModeState<TSession, TGame, TWorker> {
  return {
    mode: initialMode,
    modeEpoch: 0,
    nextSessionEpoch: 1,
    session: { phase: "idle", epoch: 0 },
    conversationTransition: undefined,
    lastCompletedTransition: undefined,
    conversationProjectOpening: undefined,
  };
}

/** Return the currently readable project session (including one awaiting replacement). */
export function activeProjectSession<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
): TSession | null {
  if (state.session.phase === "open") return state.session.session;
  if (state.session.phase === "opening") return state.session.previousSession?.session ?? null;
  return null;
}

/**
 * Return the currently mounted open project session, or null while idle, opening
 * a replacement, or failed. Unlike `liveProjectSession`, this retains a mounted
 * session whose backing project became read-only (stale or removed in another tab)
 * so workspace editors, recovery downloads, and teardown still reach it.
 */
export function mountedProjectSession<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
): TSession | null {
  return state.session.phase === "open" ? state.session.session : null;
}

/** Return the live writable open project session, or null if idle, opening, failed, or closed. */
export function liveProjectSession<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
): TSession | null {
  return state.session.phase === "open" && !state.session.session.closed
    ? state.session.session
    : null;
}

/** Return the run token that owns checkpoints while opening or open. */
export function sessionRunScope<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
): string | undefined {
  if (state.session.phase === "opening") return state.session.runToken;
  if (state.session.phase === "open") return state.session.session.runToken;
  return undefined;
}

export function isSessionEpochCurrent<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
  epoch: number,
): boolean {
  return state.session.epoch === epoch;
}

export function isModeEpochCurrent<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
  modeEpoch: number,
  expectedMode?: ProjectMode,
): boolean {
  return (
    state.modeEpoch === modeEpoch && (expectedMode === undefined || state.mode === expectedMode)
  );
}

/** Return the active Create transition task when it matches `{ mode: "create", game, worker }`. */
export function matchConversationTransition<
  TSession extends DisposableProjectSession,
  TGame,
  TWorker,
>(
  state: SessionModeState<TSession, TGame, TWorker>,
  mode: ProjectMode,
  game: TGame | null,
  worker: TWorker | null,
): Promise<boolean> | undefined {
  if (
    mode === "create" &&
    state.mode === "create" &&
    state.conversationTransition !== undefined &&
    state.conversationTransition.game === game &&
    state.conversationTransition.worker === worker
  )
    return state.conversationTransition.task;
  return undefined;
}

/** Return the active conversation project opening task when it matches `{ game, worker }`. */
export function matchConversationProjectOpening<
  TSession extends DisposableProjectSession,
  TGame,
  TWorker,
>(
  state: SessionModeState<TSession, TGame, TWorker>,
  game: TGame,
  worker: TWorker | null,
): Promise<TSession | null> | undefined {
  if (
    state.conversationProjectOpening !== undefined &&
    state.conversationProjectOpening.game === game &&
    state.conversationProjectOpening.worker === worker
  )
    return state.conversationProjectOpening.task;
  return undefined;
}

/**
 * Verify that an awaited conversation transition completed for the still-current
 * mode, worker, and (possibly forked) game without being retired or superseded.
 */
export function isConversationTransitionSatisfied<
  TSession extends DisposableProjectSession,
  TGame,
  TWorker,
>(
  state: SessionModeState<TSession, TGame, TWorker>,
  check: {
    readonly modeEpoch: number;
    readonly expectedMode: ProjectMode;
    readonly completed: boolean;
    readonly currentGame: TGame | null;
    readonly currentWorker: TWorker | null;
  },
): boolean {
  if (!check.completed || state.mode !== check.expectedMode) return false;
  const target =
    state.conversationTransition?.modeEpoch === check.modeEpoch
      ? state.conversationTransition
      : state.lastCompletedTransition?.modeEpoch === check.modeEpoch
        ? state.lastCompletedTransition
        : undefined;
  if (target === undefined) return false;
  return target.game === check.currentGame && target.worker === check.currentWorker;
}

export function stepSessionMode<TSession extends DisposableProjectSession, TGame, TWorker>(
  state: SessionModeState<TSession, TGame, TWorker>,
  event: SessionModeEvent<TSession, TGame, TWorker>,
): SessionModeStep<TSession, TGame, TWorker> {
  const effects: SessionModeEffect<TSession, TGame, TWorker>[] = [];

  switch (event.type) {
    case "beginSessionOpen": {
      const previousSession =
        state.session.phase === "open"
          ? { session: state.session.session, epoch: state.session.epoch }
          : state.session.phase === "opening"
            ? state.session.previousSession
            : null;
      const epoch = state.nextSessionEpoch;
      return {
        state: {
          ...state,
          nextSessionEpoch: epoch + 1,
          session: {
            phase: "opening",
            epoch,
            runToken: event.runToken,
            task: event.task,
            previousSession,
          },
        },
        effects,
      };
    }

    case "releasePreviousSession": {
      if (
        state.session.phase !== "opening" ||
        state.session.epoch !== event.epoch ||
        state.session.previousSession === null
      )
        return { state, effects };
      effects.push({ type: "disposeSession", session: state.session.previousSession.session });
      return {
        state: {
          ...state,
          session: {
            ...state.session,
            previousSession: null,
          },
        },
        effects,
      };
    }

    case "resolveSessionOpen": {
      if (state.session.phase === "opening" && state.session.epoch === event.epoch) {
        if (
          state.session.previousSession !== null &&
          state.session.previousSession.session !== event.session &&
          !state.session.previousSession.session.closed
        )
          effects.push({ type: "disposeSession", session: state.session.previousSession.session });
        return {
          state: {
            ...state,
            session: {
              phase: "open",
              epoch: event.epoch,
              session: event.session,
            },
          },
          effects,
        };
      }
      if (event.session !== activeProjectSession(state) && !event.session.closed)
        effects.push({ type: "disposeSession", session: event.session });
      return { state, effects };
    }

    case "failSessionOpen": {
      if (state.session.epoch !== event.epoch) return { state, effects };
      if (state.session.phase === "opening") {
        if (state.session.previousSession !== null)
          effects.push({ type: "disposeSession", session: state.session.previousSession.session });
        return {
          state: {
            ...state,
            session: {
              phase: "failed",
              epoch: event.epoch,
              runToken: state.session.runToken,
              error: event.error,
            },
          },
          effects,
        };
      }
      if (state.session.phase === "open") {
        effects.push({ type: "disposeSession", session: state.session.session });
        return {
          state: {
            ...state,
            session: {
              phase: "failed",
              epoch: event.epoch,
              runToken: state.session.session.runToken,
              error: event.error,
            },
          },
          effects,
        };
      }
      return { state, effects };
    }

    case "abortSessionOpen": {
      if (state.session.phase !== "opening" || state.session.epoch !== event.epoch)
        return { state, effects };
      if (state.session.previousSession !== null && !state.session.previousSession.session.closed) {
        return {
          state: {
            ...state,
            session: {
              phase: "open",
              epoch: state.session.previousSession.epoch,
              session: state.session.previousSession.session,
            },
          },
          effects,
        };
      }
      // Dispose any superseded previous session before dropping it to idle so its
      // journal lock and listeners are released (its closed getter may already be
      // true purely because the replacement epoch superseded its current() guard).
      if (state.session.previousSession !== null)
        effects.push({ type: "disposeSession", session: state.session.previousSession.session });
      const epoch = state.nextSessionEpoch;
      return {
        state: {
          ...state,
          nextSessionEpoch: epoch + 1,
          session: { phase: "idle", epoch },
        },
        effects,
      };
    }

    case "resetSession": {
      const existing = activeProjectSession(state);
      if (existing !== null) effects.push({ type: "disposeSession", session: existing });
      const epoch = state.nextSessionEpoch;
      return {
        state: {
          ...state,
          nextSessionEpoch: epoch + 1,
          session: { phase: "idle", epoch },
          conversationProjectOpening: undefined,
        },
        effects,
      };
    }

    case "closeProject": {
      if (state.conversationTransition !== undefined) {
        effects.push({
          type: "retireConversationTransition",
          transition: state.conversationTransition,
        });
      }
      const existing = activeProjectSession(state);
      if (existing !== null) effects.push({ type: "disposeSession", session: existing });
      const epoch = state.nextSessionEpoch;
      return {
        state: {
          ...state,
          modeEpoch: state.modeEpoch + 1,
          nextSessionEpoch: epoch + 1,
          session: { phase: "idle", epoch },
          conversationTransition: undefined,
          lastCompletedTransition: undefined,
          conversationProjectOpening: undefined,
        },
        effects,
      };
    }

    case "beginModeChange": {
      if (state.conversationTransition !== undefined) {
        effects.push({
          type: "retireConversationTransition",
          transition: state.conversationTransition,
        });
      }
      const clearFailed = state.session.phase === "failed";
      const nextEpoch = clearFailed ? state.nextSessionEpoch : state.session.epoch;
      return {
        state: {
          ...state,
          modeEpoch: state.modeEpoch + 1,
          nextSessionEpoch: clearFailed ? state.nextSessionEpoch + 1 : state.nextSessionEpoch,
          session: clearFailed ? { phase: "idle" as const, epoch: nextEpoch } : state.session,
          conversationTransition: undefined,
          lastCompletedTransition: undefined,
        },
        effects,
      };
    }

    case "commitMode": {
      if (state.modeEpoch !== event.modeEpoch) return { state, effects };
      return {
        state: { ...state, mode: event.mode },
        effects,
      };
    }

    case "rollbackMode": {
      if (state.modeEpoch !== event.modeEpoch) return { state, effects };
      const clearFailed = state.session.phase === "failed";
      const nextEpoch = clearFailed ? state.nextSessionEpoch : state.session.epoch;
      return {
        state: {
          ...state,
          mode: event.mode,
          nextSessionEpoch: clearFailed ? state.nextSessionEpoch + 1 : state.nextSessionEpoch,
          session: clearFailed ? { phase: "idle" as const, epoch: nextEpoch } : state.session,
        },
        effects,
      };
    }

    case "startConversationTransition": {
      const transition: ConversationTransitionRecord<TGame, TWorker> = {
        game: event.game,
        worker: event.worker,
        modeEpoch: event.modeEpoch,
        task: event.task,
        retire: event.retire,
      };
      if (state.modeEpoch !== event.modeEpoch) {
        effects.push({ type: "retireConversationTransition", transition });
        return { state, effects };
      }
      if (state.conversationTransition !== undefined) {
        effects.push({
          type: "retireConversationTransition",
          transition: state.conversationTransition,
        });
      }
      return {
        state: {
          ...state,
          conversationTransition: transition,
          lastCompletedTransition: undefined,
        },
        effects,
      };
    }

    case "rebindConversationTransitionGame": {
      if (
        state.conversationTransition === undefined ||
        state.conversationTransition.game !== event.fromGame ||
        state.conversationTransition.worker !== event.worker
      )
        return { state, effects };
      return {
        state: {
          ...state,
          conversationTransition: {
            ...state.conversationTransition,
            game: event.toGame,
          },
        },
        effects,
      };
    }

    case "finishConversationTransition": {
      if (state.conversationTransition?.modeEpoch !== event.modeEpoch) return { state, effects };
      return {
        state: {
          ...state,
          conversationTransition: undefined,
          lastCompletedTransition: {
            modeEpoch: event.modeEpoch,
            game: state.conversationTransition.game,
            worker: state.conversationTransition.worker,
          },
        },
        effects,
      };
    }

    case "retireConversationTransition": {
      if (state.conversationTransition === undefined) return { state, effects };
      effects.push({
        type: "retireConversationTransition",
        transition: state.conversationTransition,
      });
      return {
        state: {
          ...state,
          conversationTransition: undefined,
        },
        effects,
      };
    }

    case "startConversationProjectOpening": {
      return {
        state: {
          ...state,
          conversationProjectOpening: {
            game: event.game,
            worker: event.worker,
            task: event.task,
          },
        },
        effects,
      };
    }

    case "finishConversationProjectOpening": {
      if (state.conversationProjectOpening?.task !== event.task) return { state, effects };
      return {
        state: {
          ...state,
          conversationProjectOpening: undefined,
        },
        effects,
      };
    }
  }
}
