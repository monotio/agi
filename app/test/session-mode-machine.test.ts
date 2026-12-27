import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeProjectSession,
  createSessionModeState,
  isConversationTransitionSatisfied,
  isModeEpochCurrent,
  isSessionEpochCurrent,
  liveProjectSession,
  matchConversationProjectOpening,
  matchConversationTransition,
  mountedProjectSession,
  sessionRunScope,
  stepSessionMode,
  type DisposableProjectSession,
  type SessionModeState,
} from "../src/engine/sessionModeMachine.ts";

interface FakeSession extends DisposableProjectSession {
  disposed: number;
}

function fakeSession(runToken: string, closed = false): FakeSession {
  return {
    runToken,
    closed,
    disposed: 0,
    dispose() {
      this.disposed++;
    },
  };
}

interface FakeGame {
  readonly id: string;
}

interface FakeWorker {
  readonly id: string;
}

function runEffects(
  step: ReturnType<typeof stepSessionMode<FakeSession, FakeGame, FakeWorker>>,
): SessionModeState<FakeSession, FakeGame, FakeWorker> {
  for (const effect of step.effects) {
    if (effect.type === "disposeSession") effect.session.dispose();
    else effect.transition.retire();
  }
  return step.state;
}

test("stale opening resolution after closeProject or a newer epoch disposes the late session", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  const task1 = Promise.resolve();
  state = runEffects(
    stepSessionMode(state, { type: "beginSessionOpen", runToken: "run-1", task: task1 }),
  );
  assert.equal(state.session.phase, "opening");
  assert.equal(sessionRunScope(state), "run-1");
  const epoch1 = state.session.epoch;

  // Game closes before run-1 resolves.
  state = runEffects(stepSessionMode(state, { type: "closeProject" }));
  assert.equal(state.session.phase, "idle");
  assert.equal(sessionRunScope(state), undefined);
  assert.equal(isSessionEpochCurrent(state, epoch1), false);

  // Late resolution for epoch1 must NOT install and MUST dispose the newly-opened session.
  const staleSession = fakeSession("run-1");
  const lateStep = stepSessionMode(state, {
    type: "resolveSessionOpen",
    epoch: epoch1,
    session: staleSession,
  });
  assert.equal(lateStep.effects.length, 1);
  assert.deepEqual(lateStep.effects[0], { type: "disposeSession", session: staleSession });
  state = runEffects(lateStep);
  assert.equal(staleSession.disposed, 1);
  assert.equal(state.session.phase, "idle");
  assert.equal(activeProjectSession(state), null);

  // Superseding one opening with another also disposes a late completion from the superseded epoch.
  const task2 = Promise.resolve();
  state = runEffects(
    stepSessionMode(state, { type: "beginSessionOpen", runToken: "run-2", task: task2 }),
  );
  const epoch2 = state.session.epoch;
  const task3 = Promise.resolve();
  state = runEffects(
    stepSessionMode(state, { type: "beginSessionOpen", runToken: "run-3", task: task3 }),
  );
  const epoch3 = state.session.epoch;

  const lateRun2 = fakeSession("run-2");
  state = runEffects(
    stepSessionMode(state, { type: "resolveSessionOpen", epoch: epoch2, session: lateRun2 }),
  );
  assert.equal(lateRun2.disposed, 1);
  assert.equal(state.session.phase, "opening");
  assert.equal(state.session.epoch, epoch3);

  const liveRun3 = fakeSession("run-3");
  state = runEffects(
    stepSessionMode(state, { type: "resolveSessionOpen", epoch: epoch3, session: liveRun3 }),
  );
  assert.equal(liveRun3.disposed, 0);
  assert.equal(state.session.phase, "open");
  assert.equal(activeProjectSession(state), liveRun3);
  assert.equal(sessionRunScope(state), "run-3");
});

test("opening errors are epoch-fenced and cleared across game switches and retries", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  const task1 = Promise.resolve();
  state = runEffects(
    stepSessionMode(state, { type: "beginSessionOpen", runToken: "run-1", task: task1 }),
  );
  const epoch1 = state.session.epoch;
  const error1 = new Error("storage refused");

  state = runEffects(
    stepSessionMode(state, { type: "failSessionOpen", epoch: epoch1, error: error1 }),
  );
  assert.equal(state.session.phase, "failed");
  assert.equal(state.session.error, error1);
  assert.equal(activeProjectSession(state), null);
  assert.equal(sessionRunScope(state), undefined);

  // Switching games (closeProject) clears the failure so the next game never sees it.
  state = runEffects(stepSessionMode(state, { type: "closeProject" }));
  assert.equal(state.session.phase, "idle");
  assert.equal(isSessionEpochCurrent(state, epoch1), false);

  // A stale rejection arriving after closeProject is dropped completely.
  state = runEffects(
    stepSessionMode(state, {
      type: "failSessionOpen",
      epoch: epoch1,
      error: new Error("late error"),
    }),
  );
  assert.equal(state.session.phase, "idle");

  // Starting a fresh opening on the new game succeeds cleanly.
  const task2 = Promise.resolve();
  state = runEffects(
    stepSessionMode(state, { type: "beginSessionOpen", runToken: "run-2", task: task2 }),
  );
  const epoch2 = state.session.epoch;
  const session2 = fakeSession("run-2");
  state = runEffects(
    stepSessionMode(state, { type: "resolveSessionOpen", epoch: epoch2, session: session2 }),
  );
  assert.equal(state.session.phase, "open");
  assert.equal(activeProjectSession(state), session2);
});

test("replacing an open session disposes the previous session on resolution, failure, or close", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-1",
      task: Promise.resolve(),
    }),
  );
  const session1 = fakeSession("run-1");
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: state.session.epoch,
      session: session1,
    }),
  );
  assert.equal(activeProjectSession(state), session1);

  // Begin opening a replacement runToken; activeProjectSession retains session1 for disposal
  // while liveProjectSession returns null so callers wait for the replacement instead of reading a superseded session.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-2",
      task: Promise.resolve(),
    }),
  );
  assert.equal(activeProjectSession(state), session1);
  assert.equal(mountedProjectSession(state), null);
  assert.equal(liveProjectSession(state), null);
  assert.equal(sessionRunScope(state), "run-2");
  assert.equal(session1.disposed, 0);

  // Resolving the replacement disposes session1.
  const session2 = fakeSession("run-2");
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: state.session.epoch,
      session: session2,
    }),
  );
  assert.equal(session1.disposed, 1);
  assert.equal(session2.disposed, 0);
  assert.equal(activeProjectSession(state), session2);
  assert.equal(mountedProjectSession(state), session2);
  assert.equal(liveProjectSession(state), session2);
  // liveProjectSession returns null if an open session reports closed === true,
  // while mountedProjectSession still returns it for read-only inspection and disposal.
  (session2 as { closed: boolean }).closed = true;
  assert.equal(mountedProjectSession(state), session2);
  assert.equal(liveProjectSession(state), null);
  (session2 as { closed: boolean }).closed = false;

  // Failing a replacement also disposes the superseded session2.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-3",
      task: Promise.resolve(),
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "failSessionOpen",
      epoch: state.session.epoch,
      error: new Error("open failed"),
    }),
  );
  assert.equal(session2.disposed, 1);
  assert.equal(state.session.phase, "failed");
  assert.equal(activeProjectSession(state), null);
});

test("mode switches are fenced by monotonic modeEpoch and clear orphaned opening failures", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  assert.equal(state.mode, "play");

  // Transition 1: play -> create.
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const epochCreate = state.modeEpoch;
  state = runEffects(
    stepSessionMode(state, { type: "commitMode", modeEpoch: epochCreate, mode: "create" }),
  );
  assert.equal(state.mode, "create");
  assert.equal(isModeEpochCurrent(state, epochCreate, "create"), true);

  // Overlapping Transition 2: create -> play supersedes epochCreate.
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const epochPlay = state.modeEpoch;
  assert.ok(epochPlay > epochCreate);
  assert.equal(isModeEpochCurrent(state, epochCreate), false);

  // Stale rollback/commit from epochCreate must be ignored.
  state = runEffects(
    stepSessionMode(state, { type: "rollbackMode", modeEpoch: epochCreate, mode: "play" }),
  );
  assert.equal(state.mode, "create", "stale rollback cannot mutate mode");

  state = runEffects(
    stepSessionMode(state, { type: "commitMode", modeEpoch: epochPlay, mode: "play" }),
  );
  assert.equal(state.mode, "play");

  // Failed open followed by rollbackMode clears the orphaned failed state.
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const epochRetry = state.modeEpoch;
  state = runEffects(
    stepSessionMode(state, { type: "commitMode", modeEpoch: epochRetry, mode: "create" }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-fail",
      task: Promise.resolve(),
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "failSessionOpen",
      epoch: state.session.epoch,
      error: new Error("boom"),
    }),
  );
  assert.equal(state.session.phase, "failed");
  state = runEffects(
    stepSessionMode(state, { type: "rollbackMode", modeEpoch: epochRetry, mode: "play" }),
  );
  assert.equal(state.mode, "play");
  assert.equal(state.session.phase, "idle", "rollbackMode clears orphaned opening error");

  // A subsequent beginModeChange also clears a lingering failed state.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-fail-2",
      task: Promise.resolve(),
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "failSessionOpen",
      epoch: state.session.epoch,
      error: new Error("boom-2"),
    }),
  );
  assert.equal(state.session.phase, "failed");
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  assert.equal(state.session.phase, "idle");
});

test("conversationTransition deduplicates, rebinds forked games, and retires on close or mode switch", () => {
  const gameA: FakeGame = { id: "catalog-a" };
  const forkedA: FakeGame = { id: "forked-a" };
  const gameB: FakeGame = { id: "catalog-b" };
  const worker1: FakeWorker = { id: "w1" };
  const worker2: FakeWorker = { id: "w2" };

  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const epoch1 = state.modeEpoch;
  state = runEffects(
    stepSessionMode(state, { type: "commitMode", modeEpoch: epoch1, mode: "create" }),
  );

  let retiredCount = 0;
  const task1 = Promise.resolve(true);
  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationTransition",
      game: gameA,
      worker: worker1,
      modeEpoch: epoch1,
      task: task1,
      retire: () => {
        retiredCount++;
      },
    }),
  );

  // Matching { mode: "create", game, worker } deduplicates onto task1.
  assert.equal(matchConversationTransition(state, "create", gameA, worker1), task1);
  assert.equal(matchConversationTransition(state, "play", gameA, worker1), undefined);
  assert.equal(matchConversationTransition(state, "create", gameB, worker1), undefined);
  assert.equal(matchConversationTransition(state, "create", gameA, worker2), undefined);

  // Rebinding gameA -> forkedA preserves transition readiness after completion.
  state = runEffects(
    stepSessionMode(state, {
      type: "rebindConversationTransitionGame",
      fromGame: gameA,
      toGame: forkedA,
      worker: worker1,
    }),
  );
  assert.equal(matchConversationTransition(state, "create", forkedA, worker1), task1);
  assert.equal(matchConversationTransition(state, "create", gameA, worker1), undefined);

  state = runEffects(
    stepSessionMode(state, { type: "finishConversationTransition", modeEpoch: epoch1 }),
  );
  assert.equal(state.conversationTransition, undefined);
  assert.equal(retiredCount, 0);
  assert.equal(
    isConversationTransitionSatisfied(state, {
      modeEpoch: epoch1,
      expectedMode: "create",
      completed: true,
      currentGame: forkedA,
      currentWorker: worker1,
    }),
    true,
  );
  assert.equal(
    isConversationTransitionSatisfied(state, {
      modeEpoch: epoch1,
      expectedMode: "create",
      completed: true,
      currentGame: gameB,
      currentWorker: worker1,
    }),
    false,
  );

  // A new conversationTransition is retired on closeProject (and its satisfaction is cleared).
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const epoch2 = state.modeEpoch;
  let retired2 = 0;
  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationTransition",
      game: gameB,
      worker: worker2,
      modeEpoch: epoch2,
      task: Promise.resolve(false),
      retire: () => {
        retired2++;
      },
    }),
  );
  state = runEffects(stepSessionMode(state, { type: "closeProject" }));
  assert.equal(retired2, 1);
  assert.equal(state.conversationTransition, undefined);
  assert.equal(
    isConversationTransitionSatisfied(state, {
      modeEpoch: epoch1,
      expectedMode: "create",
      completed: true,
      currentGame: forkedA,
      currentWorker: worker1,
    }),
    false,
  );
});

test("conversationProjectOpening deduplicates per { game, worker } and clears on closeProject or resetSession", () => {
  const gameA: FakeGame = { id: "a" };
  const gameB: FakeGame = { id: "b" };
  const worker1: FakeWorker = { id: "w1" };
  const worker2: FakeWorker = { id: "w2" };
  const openingA = Promise.resolve<FakeSession | null>(null);
  const openingB = Promise.resolve<FakeSession | null>(null);

  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationProjectOpening",
      game: gameA,
      worker: worker1,
      task: openingA,
    }),
  );
  assert.equal(matchConversationProjectOpening(state, gameA, worker1), openingA);
  assert.equal(matchConversationProjectOpening(state, gameB, worker1), undefined);
  assert.equal(matchConversationProjectOpening(state, gameA, worker2), undefined);

  // closeProject clears it so a stale finish cannot interfere with a new game's opening.
  state = runEffects(stepSessionMode(state, { type: "closeProject" }));
  assert.equal(matchConversationProjectOpening(state, gameA, worker1), undefined);

  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationProjectOpening",
      game: gameB,
      worker: worker2,
      task: openingB,
    }),
  );
  // Stale finish for openingA leaves openingB untouched.
  state = runEffects(
    stepSessionMode(state, { type: "finishConversationProjectOpening", task: openingA }),
  );
  assert.equal(matchConversationProjectOpening(state, gameB, worker2), openingB);

  // Matching finish clears openingB.
  state = runEffects(
    stepSessionMode(state, { type: "finishConversationProjectOpening", task: openingB }),
  );
  assert.equal(matchConversationProjectOpening(state, gameB, worker2), undefined);

  // resetSession also clears an in-flight conversationProjectOpening.
  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationProjectOpening",
      game: gameB,
      worker: worker2,
      task: openingB,
    }),
  );
  state = runEffects(stepSessionMode(state, { type: "resetSession" }));
  assert.equal(matchConversationProjectOpening(state, gameB, worker2), undefined);
});

test("abortSessionOpen restores previousSession or idle and ignores stale epochs", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-1",
      task: Promise.resolve(),
    }),
  );
  const epoch1 = state.session.epoch;
  state = runEffects(stepSessionMode(state, { type: "abortSessionOpen", epoch: epoch1 }));
  assert.equal(state.session.phase, "idle");
  assert.equal(sessionRunScope(state), undefined);

  // Open a live session, start replacing it, then abort: previousSession stays open at its original epoch.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-2",
      task: Promise.resolve(),
    }),
  );
  const epoch2 = state.session.epoch;
  const session2 = fakeSession("run-2");
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: epoch2,
      session: session2,
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-3",
      task: Promise.resolve(),
    }),
  );
  const epoch3 = state.session.epoch;
  state = runEffects(stepSessionMode(state, { type: "abortSessionOpen", epoch: epoch3 }));
  assert.equal(state.session.phase, "open");
  assert.equal(state.session.epoch, epoch2, "restored session must keep its original epoch");
  assert.equal(activeProjectSession(state), session2);
  assert.equal(session2.disposed, 0);

  // A subsequent open allocates a strictly greater epoch than the aborted epoch3.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-4",
      task: Promise.resolve(),
    }),
  );
  const epoch4 = state.session.epoch;
  assert.ok(epoch4 > epoch3, "next epoch must never collide with an aborted replacement epoch");

  // Refusing to restore an already-closed previous session transitions to idle at a fresh epoch.
  const closedPrev: FakeSession = {
    runToken: "run-closed",
    closed: true,
    disposed: 0,
    dispose() {
      this.disposed++;
    },
  };
  let closedState = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  closedState = runEffects(
    stepSessionMode(closedState, {
      type: "beginSessionOpen",
      runToken: "run-closed",
      task: Promise.resolve(),
    }),
  );
  closedState = runEffects(
    stepSessionMode(closedState, {
      type: "resolveSessionOpen",
      epoch: closedState.session.epoch,
      session: closedPrev,
    }),
  );
  closedState = runEffects(
    stepSessionMode(closedState, {
      type: "beginSessionOpen",
      runToken: "run-next",
      task: Promise.resolve(),
    }),
  );
  const abortedEpoch = closedState.session.epoch;
  closedState = runEffects(
    stepSessionMode(closedState, { type: "abortSessionOpen", epoch: abortedEpoch }),
  );
  assert.equal(closedState.session.phase, "idle", "closed previous session must not be restored");
  assert.equal(activeProjectSession(closedState), null);
  assert.equal(
    closedPrev.disposed,
    1,
    "dropping a closed previous session on abort must still dispose it to release journal locks",
  );
  assert.ok(closedState.session.epoch > abortedEpoch);

  // Stale abortSessionOpen does nothing.
  state = runEffects(stepSessionMode(state, { type: "abortSessionOpen", epoch: epoch1 }));
  assert.equal(state.session.phase, "opening");
  assert.equal(state.session.epoch, epoch4);
});

test("replacement skips double-disposal when previous session was already closed or released", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-a",
      task: Promise.resolve(),
    }),
  );
  const sessionA: FakeSession = {
    runToken: "run-a",
    closed: false,
    disposed: 0,
    dispose() {
      this.disposed++;
      (this as { closed: boolean }).closed = true;
    },
  };
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: state.session.epoch,
      session: sessionA,
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-b",
      task: Promise.resolve(),
    }),
  );
  const epochB = state.session.epoch;
  // Simulate factory already disposing sessionA before resolveSessionOpen.
  sessionA.dispose();
  assert.equal(sessionA.disposed, 1);

  const sessionB = fakeSession("run-b");
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: epochB,
      session: sessionB,
    }),
  );
  assert.equal(sessionA.disposed, 1, "already-closed previous session must not be disposed twice");
  assert.equal(activeProjectSession(state), sessionB);
});

test("stale startConversationTransition retires immediately and failSessionOpen disposes open session", () => {
  const gameA: FakeGame = { id: "a" };
  const worker1: FakeWorker = { id: "w1" };
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));
  const staleEpoch = state.modeEpoch;
  state = runEffects(stepSessionMode(state, { type: "beginModeChange" }));

  let retired = 0;
  state = runEffects(
    stepSessionMode(state, {
      type: "startConversationTransition",
      game: gameA,
      worker: worker1,
      modeEpoch: staleEpoch,
      task: Promise.resolve(false),
      retire: () => {
        retired++;
      },
    }),
  );
  assert.equal(retired, 1);
  assert.equal(state.conversationTransition, undefined);

  // failSessionOpen during ready phase (after session was installed in "open") disposes it.
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-ready-fail",
      task: Promise.resolve(),
    }),
  );
  const readyEpoch = state.session.epoch;
  const session = fakeSession("run-ready-fail");
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: readyEpoch,
      session,
    }),
  );
  assert.equal(state.session.phase, "open");
  state = runEffects(
    stepSessionMode(state, {
      type: "failSessionOpen",
      epoch: readyEpoch,
      error: new Error("ready failed"),
    }),
  );
  assert.equal(session.disposed, 1);
  assert.equal(state.session.phase, "failed");
  assert.equal(activeProjectSession(state), null);
});

test("re-entrant closeProject inside session.dispose sees committed post-transition state", () => {
  let state = createSessionModeState<FakeSession, FakeGame, FakeWorker>();
  let observedPhaseDuringDispose = "";
  const session: FakeSession = {
    runToken: "run-reentrant",
    closed: false,
    disposed: 0,
    dispose() {
      this.disposed++;
      observedPhaseDuringDispose = state.session.phase;
      // Re-entrant closeProject while already idle must not dispose twice.
      const nested = stepSessionMode(state, { type: "closeProject" });
      state = nested.state;
      assert.equal(nested.effects.length, 0);
    },
  };
  state = runEffects(
    stepSessionMode(state, {
      type: "beginSessionOpen",
      runToken: "run-reentrant",
      task: Promise.resolve(),
    }),
  );
  state = runEffects(
    stepSessionMode(state, {
      type: "resolveSessionOpen",
      epoch: state.session.epoch,
      session,
    }),
  );
  const step = stepSessionMode(state, { type: "closeProject" });
  state = step.state;
  for (const effect of step.effects) {
    if (effect.type === "disposeSession") effect.session.dispose();
    else effect.transition.retire();
  }
  assert.equal(observedPhaseDuringDispose, "idle");
  assert.equal(session.disposed, 1);
});

test("resolveSessionOpen still disposes an obsolete session even if epoch invalidation flipped closed", () => {
  const staleHandle: DisposableProjectSession = fakeSession("run-1", true);
  let state = createSessionModeState<DisposableProjectSession, unknown, unknown>();
  const started1 = stepSessionMode(state, {
    type: "beginSessionOpen",
    runToken: "run-1",
    task: Promise.resolve(),
  });
  state = started1.state;
  const epoch1 = state.session.epoch;
  // Advance epoch so epoch1's resolution is obsolete, while staleHandle already reports closed.
  state = stepSessionMode(state, {
    type: "beginSessionOpen",
    runToken: "run-2",
    task: Promise.resolve(),
  }).state;
  const obsolete = stepSessionMode(state, {
    type: "resolveSessionOpen",
    epoch: epoch1,
    session: staleHandle,
  });
  assert.deepEqual(obsolete.effects, [{ type: "disposeSession", session: staleHandle }]);
});
