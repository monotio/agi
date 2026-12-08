import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createAudioContextMachineState,
  isAudioLocked,
  isAudioPaused,
  isAudioSessionEligible,
  shouldSilenceMasterGain,
  stepAudioContextMachine,
  type AudioContextMachineEffect,
  type AudioContextMachineEvent,
  type AudioContextMachineState,
} from "../src/audio/audioContextMachine.ts";

function run(
  initial: AudioContextMachineState,
  ...events: AudioContextMachineEvent[]
): { state: AudioContextMachineState; effects: AudioContextMachineEffect[] } {
  let state = initial;
  const effects: AudioContextMachineEffect[] = [];
  for (const event of events) {
    const step = stepAudioContextMachine(state, event);
    state = step.state;
    effects.push(...step.effects);
  }
  return { state, effects };
}

describe("audioContextMachine reducer", () => {
  it("tracks observed context state, pending operation, and pause ownership independently", () => {
    const initial = createAudioContextMachineState();
    assert.equal(initial.contextState, "uninitialized");
    assert.equal(initial.pending, "none");
    assert.equal(isAudioPaused(initial), false);
    assert.equal(isAudioLocked(initial), false);
    assert.equal(isAudioSessionEligible(initial), false);
    assert.equal(shouldSilenceMasterGain(initial), false);

    // Attach a running context with active output.
    const attached = run(
      initial,
      { type: "contextAttached", contextState: "running" },
      { type: "setOutputActive", active: true },
    );
    assert.equal(attached.state.contextState, "running");
    assert.equal(attached.state.pending, "none");
    assert.equal(isAudioSessionEligible(attached.state), true);
    assert.equal(isAudioLocked(attached.state), false);
    assert.deepEqual(attached.effects, [
      { type: "syncGain", silent: false },
      { type: "syncAudioSession", eligible: true },
    ]);

    // Multiple pause owners compose independently of mute.
    const paused = run(
      attached.state,
      { type: "setPaused", paused: true },
      { type: "setPauseOwner", owner: "worker", paused: true },
      { type: "setMuted", muted: true },
    );
    assert.equal(isAudioPaused(paused.state), true);
    assert.equal(paused.state.pending, "suspending");
    assert.equal(shouldSilenceMasterGain(paused.state), true);
    assert.equal(isAudioSessionEligible(paused.state), false);
    assert.deepEqual(paused.effects, [
      { type: "syncGain", silent: true },
      { type: "syncAudioSession", eligible: false },
      { type: "suspend", opId: 1 },
    ]);

    // Suspend settles; releasing ambient pause keeps worker hold frozen.
    const settled = run(
      paused.state,
      { type: "operationSettled", opId: 1, ok: true, contextState: "suspended" },
      { type: "setPaused", paused: false },
    );
    assert.equal(settled.state.contextState, "suspended");
    assert.equal(settled.state.pending, "none");
    assert.equal(isAudioPaused(settled.state), true);
    assert.equal(isAudioLocked(settled.state), false);
    assert.deepEqual(settled.effects, []);

    // Releasing last pause owner resumes context while staying muted.
    const released = run(settled.state, {
      type: "setPauseOwner",
      owner: "worker",
      paused: false,
    });
    assert.equal(isAudioPaused(released.state), false);
    assert.equal(released.state.muted, true);
    assert.equal(shouldSilenceMasterGain(released.state), true);
    assert.equal(isAudioSessionEligible(released.state), false);
    assert.equal(released.state.pending, "resuming");
    assert.deepEqual(released.effects, [{ type: "resume", opId: 2 }]);
  });

  it("coalesces non-gesture unlock retries but allows a trusted gesture to retry an unresolved resume", () => {
    const attached = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "suspended",
    });
    assert.equal(attached.state.pending, "resuming");
    assert.equal(attached.state.pendingId, 1);
    assert.equal(isAudioLocked(attached.state), true);
    assert.deepEqual(attached.effects, [
      { type: "syncGain", silent: false },
      { type: "resume", opId: 1 },
    ]);

    // Ordinary non-gesture retry coalesces while op 1 is still unresolved.
    const dup = stepAudioContextMachine(attached.state, {
      type: "requestUnlock",
      trustedGesture: false,
    });
    assert.deepEqual(dup.effects, []);
    assert.equal(dup.state.pendingId, 1);

    // Trusted user gesture retries even though op 1 never settled (iOS Safari).
    const retried = stepAudioContextMachine(dup.state, {
      type: "requestUnlock",
      trustedGesture: true,
    });
    assert.equal(retried.state.pending, "resuming");
    assert.equal(retried.state.pendingId, 2);
    assert.equal(retried.state.pendingFromGesture, true);
    assert.deepEqual(retried.effects, [{ type: "resume", opId: 2 }]);

    // Stale failure from op 1 is ignored and does not clear op 2.
    const stale = stepAudioContextMachine(retried.state, {
      type: "operationSettled",
      opId: 1,
      ok: false,
      contextState: "suspended",
    });
    assert.equal(stale.state.pending, "resuming");
    assert.equal(stale.state.pendingId, 2);
    assert.deepEqual(stale.effects, []);

    // Op 2 succeeds and clears locked state.
    const unlocked = stepAudioContextMachine(stale.state, {
      type: "operationSettled",
      opId: 2,
      ok: true,
      contextState: "running",
    });
    assert.equal(unlocked.state.contextState, "running");
    assert.equal(unlocked.state.pending, "none");
    assert.equal(isAudioLocked(unlocked.state), false);
    assert.deepEqual(unlocked.effects, []);
  });

  it("handles an unresolved resume followed by pause, interruption, and close", () => {
    const start = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "suspended",
    }).state;
    assert.equal(start.pending, "resuming");
    assert.equal(start.pendingId, 1);

    // 1) Pause arrives while resume is unresolved: silence immediately, suspend if running later.
    const paused = stepAudioContextMachine(start, { type: "setPaused", paused: true });
    assert.equal(shouldSilenceMasterGain(paused.state), true);
    assert.equal(isAudioLocked(paused.state), false);
    assert.deepEqual(paused.effects, [{ type: "syncGain", silent: true }]);

    const lateResolve = stepAudioContextMachine(paused.state, {
      type: "operationSettled",
      opId: 1,
      ok: true,
      contextState: "running",
    });
    assert.equal(lateResolve.state.pending, "suspending");
    assert.deepEqual(lateResolve.effects, [{ type: "suspend", opId: 2 }]);

    // 2) Interruption arrives while resume is unresolved: reports locked, no spin, gesture retries.
    const interrupted = stepAudioContextMachine(start, {
      type: "stateChanged",
      contextState: "interrupted",
    });
    assert.equal(interrupted.state.contextState, "interrupted");
    assert.equal(isAudioLocked(interrupted.state), true);
    assert.deepEqual(interrupted.effects, []);

    const nonGestureDuringInterrupt = stepAudioContextMachine(interrupted.state, {
      type: "requestUnlock",
      trustedGesture: false,
    });
    assert.deepEqual(nonGestureDuringInterrupt.effects, []);

    const gestureDuringInterrupt = stepAudioContextMachine(interrupted.state, {
      type: "requestUnlock",
      trustedGesture: true,
    });
    assert.equal(gestureDuringInterrupt.state.pending, "resuming");
    assert.deepEqual(gestureDuringInterrupt.effects, [{ type: "resume", opId: 2 }]);

    // 3) Close arrives while resume is unresolved: silences, closes, ignores stale completions.
    // Suspended output was never audioSession-eligible, so close only needs syncGain.
    const withOutput = stepAudioContextMachine(start, {
      type: "setOutputActive",
      active: true,
    }).state;
    const closed = stepAudioContextMachine(withOutput, { type: "close" });
    assert.equal(closed.state.closed, true);
    assert.equal(closed.state.contextState, "closed");
    assert.equal(closed.state.pending, "none");
    assert.equal(isAudioLocked(closed.state), false);
    assert.equal(isAudioSessionEligible(closed.state), false);
    assert.deepEqual(closed.effects, [{ type: "syncGain", silent: true }]);

    const afterClose = run(
      closed.state,
      { type: "operationSettled", opId: 1, ok: true, contextState: "running" },
      { type: "stateChanged", contextState: "running" },
      { type: "setPaused", paused: false },
      { type: "requestUnlock", trustedGesture: true },
      { type: "setOutputActive", active: true },
    );
    assert.equal(afterClose.state, closed.state);
    assert.deepEqual(afterClose.effects, []);
  });

  it("keeps gain silent and re-suspends cleanly on spontaneous running while paused", () => {
    const start = run(
      createAudioContextMachineState(),
      { type: "contextAttached", contextState: "suspended" },
      { type: "setPaused", paused: true },
    ).state;
    // Note: op 1 (resume) is still pending/unresolved when WebKit spontaneously flips to running!
    assert.equal(start.pending, "resuming");
    assert.equal(start.pendingId, 1);

    const spontaneous = stepAudioContextMachine(start, {
      type: "stateChanged",
      contextState: "running",
    });
    assert.equal(spontaneous.state.contextState, "running");
    assert.equal(spontaneous.state.pending, "suspending");
    assert.equal(spontaneous.state.pendingId, 2);
    assert.deepEqual(spontaneous.effects, [
      { type: "syncGain", silent: true },
      { type: "suspend", opId: 2 },
    ]);

    // Stale completion of op 1 does not wedge op 2.
    const stale = stepAudioContextMachine(spontaneous.state, {
      type: "operationSettled",
      opId: 1,
      ok: true,
      contextState: "running",
    });
    assert.equal(stale.state.pending, "suspending");
    assert.equal(stale.state.pendingId, 2);
    assert.deepEqual(stale.effects, []);

    // Op 2 lands suspended; a second spontaneous running re-suspends again.
    const landed = stepAudioContextMachine(stale.state, {
      type: "operationSettled",
      opId: 2,
      ok: true,
      contextState: "suspended",
    });
    assert.equal(landed.state.contextState, "suspended");
    assert.equal(landed.state.pending, "none");

    const again = stepAudioContextMachine(landed.state, {
      type: "stateChanged",
      contextState: "running",
    });
    assert.equal(again.state.pending, "suspending");
    assert.deepEqual(again.effects, [
      { type: "syncGain", silent: true },
      { type: "suspend", opId: 3 },
    ]);
  });

  it("coalesces pause-release-pause and reconciles release-while-suspending without stray calls", () => {
    const running = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "running",
    }).state;

    // Pause -> release -> pause while suspend is in flight: no stray resume when suspend lands.
    const folded = run(
      running,
      { type: "setPaused", paused: true },
      { type: "setPaused", paused: false },
      { type: "setPaused", paused: true },
      { type: "operationSettled", opId: 1, ok: true, contextState: "suspended" },
    );
    assert.equal(folded.state.contextState, "suspended");
    assert.equal(folded.state.pending, "none");
    assert.deepEqual(
      folded.effects.filter((e) => e.type === "suspend" || e.type === "resume"),
      [{ type: "suspend", opId: 1 }],
    );

    // Pause -> release while suspend is in flight: reconciles with resume when suspend lands.
    const released = run(
      running,
      { type: "setPaused", paused: true },
      { type: "setPaused", paused: false },
      { type: "operationSettled", opId: 1, ok: true, contextState: "suspended" },
    );
    assert.equal(released.state.pending, "resuming");
    assert.deepEqual(
      released.effects.filter((e) => e.type === "suspend" || e.type === "resume"),
      [
        { type: "suspend", opId: 1 },
        { type: "resume", opId: 2 },
      ],
    );
  });

  it("does not spin on rejected non-gesture resume or rejected suspend, but retries on gesture or next pause", () => {
    const attached = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "suspended",
    }).state;
    const rejected = stepAudioContextMachine(attached, {
      type: "operationSettled",
      opId: 1,
      ok: false,
      contextState: "suspended",
    });
    assert.equal(rejected.state.pending, "none");
    assert.equal(isAudioLocked(rejected.state), true);
    assert.deepEqual(rejected.effects, []);

    // Repeated non-gesture unlock (e.g. 60Hz ticks) does not spam resume.
    const suppressed = stepAudioContextMachine(rejected.state, {
      type: "requestUnlock",
      trustedGesture: false,
    });
    assert.deepEqual(suppressed.effects, []);

    // Trusted gesture retries immediately.
    const gestureRetry = stepAudioContextMachine(suppressed.state, {
      type: "requestUnlock",
      trustedGesture: true,
    });
    assert.deepEqual(gestureRetry.effects, [{ type: "resume", opId: 2 }]);

    // Rejected suspend keeps gain silent without spinning; a later pause retries.
    const running = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "running",
    }).state;
    const failedSuspend = run(
      running,
      { type: "setPaused", paused: true },
      { type: "operationSettled", opId: 1, ok: false, contextState: "running" },
    );
    assert.equal(failedSuspend.state.pending, "none");
    assert.equal(shouldSilenceMasterGain(failedSuspend.state), true);
    assert.deepEqual(
      failedSuspend.effects.filter((e) => e.type === "suspend"),
      [{ type: "suspend", opId: 1 }],
    );

    const retryPause = run(
      failedSuspend.state,
      { type: "setPaused", paused: false },
      { type: "setPaused", paused: true },
    );
    assert.deepEqual(
      retryPause.effects.filter((e) => e.type === "suspend"),
      [{ type: "suspend", opId: 2 }],
    );
  });

  it("preserves a pending suspend across interrupted so settlement issues the owed resume", () => {
    const running = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "running",
    }).state;

    // Pause starts suspend op 1; release arrives while suspend is still pending.
    const pendingRelease = run(
      running,
      { type: "setPaused", paused: true },
      { type: "setPaused", paused: false },
    );
    assert.equal(pendingRelease.state.pending, "suspending");
    assert.equal(pendingRelease.state.pendingId, 1);
    assert.equal(isAudioPaused(pendingRelease.state), false);

    // OS interruption arrives before suspend op 1 settles: pending op must be preserved.
    const interrupted = stepAudioContextMachine(pendingRelease.state, {
      type: "stateChanged",
      contextState: "interrupted",
    });
    assert.equal(interrupted.state.contextState, "interrupted");
    assert.equal(interrupted.state.pending, "suspending");
    assert.equal(interrupted.state.pendingId, 1);

    // Suspend op 1 settles suspended with no pause owner remaining -> owes resume op 2.
    const settled = stepAudioContextMachine(interrupted.state, {
      type: "operationSettled",
      opId: 1,
      ok: true,
      contextState: "suspended",
    });
    assert.equal(settled.state.pending, "resuming");
    assert.equal(settled.state.pendingId, 2);
    assert.deepEqual(settled.effects, [{ type: "resume", opId: 2 }]);
  });

  it("only marks audioSession eligible when observed context state is running", () => {
    const attached = stepAudioContextMachine(createAudioContextMachineState(), {
      type: "contextAttached",
      contextState: "suspended",
    }).state;

    // Output while locked/suspended must not emit audioSession eligibility.
    const lockedOutput = stepAudioContextMachine(attached, {
      type: "setOutputActive",
      active: true,
    });
    assert.equal(isAudioLocked(lockedOutput.state), true);
    assert.equal(isAudioSessionEligible(lockedOutput.state), false);
    assert.deepEqual(lockedOutput.effects, []);

    // Transitioning to running makes the active output eligible.
    const running = stepAudioContextMachine(lockedOutput.state, {
      type: "stateChanged",
      contextState: "running",
    });
    assert.equal(isAudioSessionEligible(running.state), true);
    assert.deepEqual(running.effects, [{ type: "syncAudioSession", eligible: true }]);

    // Transitioning to interrupted releases eligibility while keeping outputActive.
    const interrupted = stepAudioContextMachine(running.state, {
      type: "stateChanged",
      contextState: "interrupted",
    });
    assert.equal(interrupted.state.outputActive, true);
    assert.equal(isAudioSessionEligible(interrupted.state), false);
    assert.deepEqual(interrupted.effects, [{ type: "syncAudioSession", eligible: false }]);
  });
});
