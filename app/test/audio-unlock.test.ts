import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AgiAudio } from "../src/audio/AgiAudio.ts";
import { createAudioGestureAdapter } from "../src/audio/audioGesture.ts";
import { createAudioSessionCoordinator } from "../src/audio/audioSession.ts";

/**
 * Phone browsers only let sound start from inside a tap or key press. iOS
 * Safari keeps a context created outside a gesture suspended, and after the
 * player switches apps it parks the context in its own "interrupted" state.
 * The player-visible rule: the next tap or key press turns the game's sound
 * back on, unless something deliberately holds the game paused.
 *
 * The double records every call in order so a test can tell whether resume()
 * reached the context synchronously, inside the gesture, before any await.
 */
function context(
  initial: "running" | "suspended" | "interrupted" = "suspended",
  session: { type: string } | null = null,
) {
  const calls: string[] = [];
  const locks: boolean[] = [];
  const listeners = new Set<() => void>();
  const params = () => ({
    value: 0,
    setValueAtTime(value: number) {
      this.value = value;
    },
    linearRampToValueAtTime(value: number) {
      this.value = value;
    },
  });
  const node = () => ({ connect() {}, disconnect() {}, start() {}, stop() {} });
  const ctx = {
    state: initial as string,
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    addEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.delete(listener);
    },
    suspend(): Promise<void> {
      calls.push("suspend");
      return new Promise<void>(() => {});
    },
    resume(): Promise<void> {
      calls.push("resume");
      // Like WebKit without a gesture: the promise waits for the context to start.
      return new Promise<void>(() => {});
    },
    close(): Promise<void> {
      calls.push("close");
      ctx.state = "closed";
      return Promise.resolve();
    },
    createGain: () => ({ ...node(), gain: params() }),
    createOscillator: () => ({ ...node(), type: "square", frequency: params() }),
    createBuffer: (_channels: number, length: number) => {
      const data = new Float32Array(length);
      return { length, getChannelData: () => data };
    },
    createBufferSource: () => ({ ...node(), buffer: null, loop: false, playbackRate: params() }),
    createBiquadFilter: () => ({ ...node(), type: "bandpass", Q: params(), frequency: params() }),
  };
  let created = 0;
  const audioSession = createAudioSessionCoordinator(() => session);
  const audio = new AgiAudio({
    contextFactory: () => {
      created++;
      calls.push(`create (session ${session?.type ?? "none"})`);
      return ctx as unknown as AudioContext;
    },
    audioSession,
    onSoundLockChange: (locked) => locks.push(locked),
  });
  return {
    ctx,
    calls,
    locks,
    audio,
    created: () => created,
    osChange(state: string) {
      ctx.state = state;
      for (const listener of listeners) listener();
    },
  };
}

describe("a tap or key press turns phone audio on", () => {
  it("creates and resumes the context inside the gesture when no sound has played yet", () => {
    const { audio, calls, created } = context("suspended");
    void audio.resume();
    assert.equal(created(), 1, "the tap creates the context, not a later sound");
    assert.ok(calls.includes("resume"), "resume reaches the context before any await");
  });

  it("resumes a context iOS interrupted when the player switched apps", () => {
    const { audio, calls, osChange } = context("running");
    void audio.resume();
    calls.length = 0;
    osChange("interrupted");
    assert.equal(audio.isLocked, true, "interruption surfaces as locked without spinning resume");
    assert.deepEqual(calls, [], "no non-gesture resume while iOS holds the interruption");
    void audio.resume();
    assert.deepEqual(calls, ["resume"]);
  });

  it("asks an interrupted context to come back when a held pause releases", () => {
    const { audio, calls, osChange } = context("running");
    void audio.resume();
    audio.setPaused(true);
    osChange("suspended");
    calls.length = 0;
    osChange("interrupted");
    assert.deepEqual(calls, []);
    audio.setPaused(false);
    assert.deepEqual(calls, ["resume"], "releasing pause reconciles the interrupted context");
  });

  it("leaves an interrupted context alone while the game is paused", () => {
    const { audio, calls, osChange } = context("running");
    void audio.resume();
    audio.setPaused(true);
    calls.length = 0;
    osChange("interrupted");
    void audio.resume();
    assert.ok(!calls.includes("resume"), "a pause outranks the unlock");
  });

  it("never creates a context after close()", async () => {
    const { audio, created } = context("suspended");
    await audio.close();
    void audio.resume();
    assert.equal(created(), 0);
  });

  it("never creates or resumes a context while muted, and unlocks once unmuted", () => {
    const fresh = context("suspended");
    fresh.audio.setMuted(true);
    fresh.audio.unlockFromGesture();
    void fresh.audio.resume();
    assert.equal(fresh.created(), 0, "muted gesture never creates a context");
    assert.deepEqual(fresh.calls, []);

    fresh.audio.setMuted(false);
    fresh.audio.unlockFromGesture();
    assert.equal(fresh.created(), 1);
    assert.deepEqual(fresh.calls, ["create (session none)", "resume"]);

    // Existing suspended context stays untouched while muted.
    const existing = context("suspended");
    existing.audio.output({ kind: "speaker", divisor: 2712 });
    existing.calls.length = 0;
    existing.audio.setMuted(true);
    existing.audio.unlockFromGesture();
    void existing.audio.resume();
    assert.deepEqual(existing.calls, [], "muted gesture never resumes an existing context");
  });
});

/**
 * iOS gives Web Audio the "ambient" audio session, which the ring/silent
 * switch mutes. The player-visible rule: where the browser has the Audio
 * Session API, running audible game sound claims "playback" so it plays with
 * the switch on or off, while idle/locked creation leaves background music
 * alone and stopping/closing restores the prior session.
 */
describe("phone sound plays with the silent switch on", () => {
  it("leaves background music alone until running audible output plays, then claims and restores playback", async () => {
    const session = { type: "auto" };
    const { audio, calls, osChange } = context("suspended", session);
    void audio.resume();
    assert.equal(
      session.type,
      "auto",
      "unlocking while silent/locked leaves background audio alone",
    );
    assert.equal(calls[0], "create (session auto)");
    assert.ok(calls.includes("resume"));

    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(session.type, "auto", "locked output does not claim playback yet");

    osChange("running");
    assert.equal(session.type, "playback", "running audible output claims playback");

    await audio.close();
    assert.equal(session.type, "auto", "closing restores the prior audio session");
  });

  it("claims playback when the first sound plays on a running context", async () => {
    const session = { type: "auto" };
    const { audio } = context("running", session);
    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(session.type, "playback");
    await audio.close();
    assert.equal(session.type, "auto");
  });

  it("plays on in a browser without the Audio Session API", () => {
    const { audio, calls } = context("suspended", null);
    void audio.resume();
    assert.equal(calls[0], "create (session none)");
    assert.ok(calls.includes("resume"));
  });

  it("still turns sound on when the browser refuses the session type", () => {
    const session = {
      get type() {
        return "auto";
      },
      set type(_value: string) {
        throw new TypeError("unsupported");
      },
    };
    const { audio, calls } = context("suspended", session);
    void audio.resume();
    assert.ok(calls.includes("resume"));
  });
});

/**
 * The player-visible rule: the play strip says to tap for sound exactly while
 * the sound is off waiting for a tap or key press, and never for a pause the
 * game holds on purpose, mute, or before audio is requested. (A page cannot
 * see the silent switch.)
 */
describe("the tap-for-sound hint follows the sound lock", () => {
  it("starts unlocked before any context is requested", () => {
    const { audio, locks } = context("suspended");
    assert.equal(audio.isLocked, false);
    assert.deepEqual(locks, []);
  });

  it("stays locked while the browser holds the new context suspended", () => {
    const { audio, locks } = context("suspended");
    void audio.resume();
    assert.equal(audio.isLocked, true);
    assert.deepEqual(locks, [true]);
  });

  it("reconciles prewarmed contexts that are already running vs still suspended", () => {
    const runningLocks: boolean[] = [];
    const runningGesture = createAudioGestureAdapter(
      () =>
        ({
          state: "running",
          currentTime: 0,
          sampleRate: 48000,
          destination: {},
          addEventListener() {},
          removeEventListener() {},
          createGain: () => ({
            connect() {},
            disconnect() {},
            gain: { value: 0, setValueAtTime() {} },
          }),
        }) as unknown as AudioContext,
    );
    runningGesture.unlock();
    const runningAudio = new AgiAudio({
      prewarmed: runningGesture.take(),
      onSoundLockChange: (locked) => runningLocks.push(locked),
    });
    assert.equal(runningAudio.isLocked, false);
    assert.deepEqual(runningLocks, []);

    const suspendedLocks: boolean[] = [];
    const suspendedGesture = createAudioGestureAdapter(
      () =>
        ({
          state: "suspended",
          currentTime: 0,
          sampleRate: 48000,
          destination: {},
          addEventListener() {},
          removeEventListener() {},
          resume: () => new Promise<void>(() => {}),
          createGain: () => ({
            connect() {},
            disconnect() {},
            gain: { value: 0, setValueAtTime() {} },
          }),
        }) as unknown as AudioContext,
    );
    suspendedGesture.unlock();
    const suspendedAudio = new AgiAudio({
      prewarmed: suspendedGesture.take(),
      onSoundLockChange: (locked) => suspendedLocks.push(locked),
    });
    assert.equal(suspendedAudio.isLocked, true);
    assert.deepEqual(suspendedLocks, [true]);
  });

  it("unlocks once the context runs, locks again when iOS interrupts it, and clears on close", async () => {
    const { audio, locks, osChange } = context("suspended");
    void audio.resume();
    osChange("running");
    assert.equal(audio.isLocked, false);
    osChange("interrupted");
    assert.equal(audio.isLocked, true);
    await audio.close();
    assert.equal(audio.isLocked, false);
    assert.deepEqual(locks, [true, false, true, false]);
  });

  it("is not locked while the game is paused on purpose or muted", () => {
    const { audio, locks, osChange } = context("running");
    void audio.resume();
    audio.setPaused(true);
    osChange("suspended");
    assert.equal(audio.isLocked, false);
    assert.deepEqual(locks, []);

    // Ambient pause suppresses an active lock and restores it on unpause if still blocked.
    audio.setPaused(false);
    assert.equal(audio.isLocked, true);
    audio.setPaused(true);
    assert.equal(audio.isLocked, false);
    audio.setPaused(false);
    assert.equal(audio.isLocked, true);

    // Named pause owner also suppresses lock.
    audio.setPauseOwner("worker", true);
    assert.equal(audio.isLocked, false);
    audio.setPauseOwner("worker", false);
    assert.equal(audio.isLocked, true);

    // Mute suppresses lock until unmuted.
    audio.setMuted(true);
    assert.equal(audio.isLocked, false);
    audio.setMuted(false);
    assert.equal(audio.isLocked, true);

    assert.deepEqual(locks, [true, false, true, false, true, false, true]);
  });
});
