import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AgiAudio } from "../src/audio/AgiAudio.ts";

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
  const listeners: (() => void)[] = [];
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
    addEventListener(_type: string, listener: () => void) {
      listeners.push(listener);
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
  const audio = new AgiAudio({
    contextFactory: () => {
      created++;
      calls.push(`create (session ${session?.type ?? "none"})`);
      return ctx as unknown as AudioContext;
    },
    audioSession: session,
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
    calls.length = 0;
    void audio.resume();
    assert.deepEqual(calls, ["resume"]);
  });

  it("asks an interrupted context to come back on its own when nothing holds a pause", () => {
    const { audio, calls, osChange } = context("running");
    void audio.resume();
    calls.length = 0;
    osChange("interrupted");
    assert.deepEqual(calls, ["resume"]);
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

  it("never creates a context after close()", () => {
    const { audio, created } = context("suspended");
    audio.close();
    void audio.resume();
    assert.equal(created(), 0);
  });
});

/**
 * iOS gives Web Audio the "ambient" audio session, which the ring/silent
 * switch mutes. The player-visible rule: where the browser has the Audio
 * Session API, the game plays like a music app, with the switch on or off.
 */
describe("phone sound plays with the silent switch on", () => {
  it("claims the playback session before the tap creates the context", () => {
    const session = { type: "auto" };
    const { audio, calls } = context("suspended", session);
    void audio.resume();
    assert.equal(session.type, "playback");
    assert.equal(calls[0], "create (session playback)");
    assert.ok(calls.includes("resume"));
  });

  it("claims it too when the first sound creates the context", () => {
    const session = { type: "auto" };
    const { audio, calls } = context("running", session);
    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(calls[0], "create (session playback)");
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
 * game holds on purpose. (A page cannot see the silent switch.)
 */
describe("the tap-for-sound hint follows the sound lock", () => {
  it("is locked before any context exists", () => {
    const { audio } = context("suspended");
    assert.equal(audio.soundLocked, true);
  });

  it("stays locked while the browser holds the new context suspended", () => {
    const { audio, locks } = context("suspended");
    void audio.resume();
    assert.equal(audio.soundLocked, true);
    assert.deepEqual(locks, [true]);
  });

  it("unlocks once the context runs, and locks again when iOS interrupts it", () => {
    const { audio, locks, osChange } = context("suspended");
    void audio.resume();
    osChange("running");
    assert.equal(audio.soundLocked, false);
    osChange("interrupted");
    assert.equal(audio.soundLocked, true);
    assert.deepEqual(locks, [true, false, true]);
  });

  it("is not locked while the game is paused on purpose", () => {
    const { audio, osChange } = context("running");
    void audio.resume();
    audio.setPaused(true);
    osChange("suspended");
    assert.equal(audio.soundLocked, false);
  });
});
