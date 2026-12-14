import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgiAudio } from "../src/audio/AgiAudio.ts";
import { SoundAudition } from "../src/audio/soundAudition.ts";
import { createAudioSessionCoordinator } from "../src/audio/audioSession.ts";
import { createSoundPreview } from "../src/studio/sound/soundPreview.ts";

function hostAStream(generation: number) {
  return { namespace: "host-a", generation };
}

function fakeAudioContext(initialState: "running" | "suspended" = "running") {
  const params = () => ({
    value: 0,
    setValueAtTime(value: number) {
      this.value = value;
    },
    linearRampToValueAtTime(value: number) {
      this.value = value;
    },
    cancelScheduledValues() {},
  });
  const node = () => ({
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
    onended: null as (() => void) | null,
  });
  const listeners = new Set<() => void>();
  const ctx = {
    state: initialState as string,
    currentTime: 10,
    sampleRate: 48000,
    destination: {},
    addEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.delete(listener);
    },
    fireState(next: "running" | "suspended" | "interrupted" | "closed") {
      ctx.state = next;
      for (const listener of listeners) listener();
    },
    suspend() {
      ctx.fireState("suspended");
      return Promise.resolve();
    },
    resume() {
      ctx.fireState("running");
      return Promise.resolve();
    },
    close() {
      ctx.state = "closed";
      return Promise.resolve();
    },
    createGain: () => ({ ...node(), gain: params() }),
    createOscillator: () => ({ ...node(), type: "square", frequency: params() }),
    createBuffer: (_c: number, length: number) => {
      const data = new Float32Array(length);
      return { data, length, getChannelData: () => data };
    },
    createBufferSource: () => ({ ...node(), buffer: null, loop: false, playbackRate: params() }),
    createChannelMerger: () => node(),
    createIIRFilter: () => node(),
    createBiquadFilter: () => ({ ...node(), type: "bandpass", Q: params(), frequency: params() }),
  };
  return ctx;
}

function fakeTimers() {
  let seq = 0;
  const scheduled = new Map<number, { cb: () => void; ms: number }>();
  return {
    scheduled,
    timer: {
      setTimeout(cb: () => void, ms: number): unknown {
        const id = ++seq;
        scheduled.set(id, { cb, ms });
        return id;
      },
      clearTimeout(handle: unknown): void {
        if (typeof handle === "number") scheduled.delete(handle);
      },
    },
    flushNext(): boolean {
      const first = scheduled.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      scheduled.delete(id);
      entry.cb();
      return true;
    },
  };
}

describe("audioSession coordinator", () => {
  it("leaves audioSession.type untouched when no eligible output is active, muted, or paused", async () => {
    const writes: string[] = [];
    let currentType = "ambient";
    const fakeSession = {
      get type() {
        return currentType;
      },
      set type(next: string) {
        currentType = next;
        writes.push(next);
      },
    };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext("suspended");
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
    });

    // Gesture unlock / context creation alone (like Home) must not touch background music.
    await audio.resume();
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, []);

    // Output while muted must not acquire playback.
    audio.setMuted(true);
    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, []);

    // Unmuting while paused must still not acquire playback.
    audio.setPaused(true);
    audio.setMuted(false);
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, []);

    // Releasing pause with active unmuted output acquires playback.
    audio.setPaused(false);
    assert.equal(currentType, "playback");
    assert.deepEqual(writes, ["playback"]);

    // Muting restores prior type immediately.
    audio.setMuted(true);
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, ["playback", "ambient"]);

    await audio.close();
  });

  it("coordinates audioSession.type across gameplay and Studio preview, restoring only on last release", async () => {
    const fakeSession = { type: "auto" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const gameCtx = fakeAudioContext();
    const previewCtx = fakeAudioContext();

    const gameplay = new AgiAudio({
      contextFactory: () => gameCtx as unknown as AudioContext,
      audioSession: coordinator,
    });
    const studioAudio = new AgiAudio({
      contextFactory: () => previewCtx as unknown as AudioContext,
      audioSession: coordinator,
    });

    // Gameplay starts playing -> acquires "playback".
    gameplay.output({ kind: "speaker", divisor: 2712 });
    assert.equal(fakeSession.type, "playback");
    assert.equal(coordinator.activeCount, 1);

    // Studio audition starts while gameplay is paused -> stays "playback" without flapping.
    studioAudio.output({ kind: "speaker", divisor: 1356 });
    assert.equal(coordinator.activeCount, 2);
    gameplay.setPaused(true);
    assert.equal(coordinator.activeCount, 1);
    assert.equal(fakeSession.type, "playback");

    // Studio closes -> last eligible owner released -> restores "auto".
    await studioAudio.close();
    assert.equal(coordinator.activeCount, 0);
    assert.equal(fakeSession.type, "auto");

    // Gameplay unpauses while still playing -> acquires "playback" again.
    gameplay.setPaused(false);
    assert.equal(fakeSession.type, "playback");

    // Gameplay closes -> restores "auto".
    await gameplay.close();
    assert.equal(fakeSession.type, "auto");
  });

  it("wires Studio createSoundPreview into the shared audioSession coordinator", async () => {
    const fakeSession = { type: "ambient" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext();
    const preview = createSoundPreview({
      acquirePauseLease: async () => ({ release() {} }),
      audioSession: coordinator,
      contextFactory: () => ctx as unknown as AudioContext,
    });
    // Constructing or setting a target never interrupts background music.
    preview.setTarget({
      projectId: "p",
      documentId: "sound:1",
      revision: 1,
      profileId: "2.936",
      payload: Uint8Array.from([
        8, 0, 15, 0, 17, 0, 19, 0, 4, 0, 1, 0x80, 0x90, 255, 255, 255, 255, 255, 255, 255, 255,
      ]),
    });
    assert.equal(fakeSession.type, "ambient");
    await preview.close();
    assert.equal(fakeSession.type, "ambient");
  });

  it("holds playback session through scheduled tail samples after outputTick completes", async () => {
    const fakeSession = { type: "auto" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext();
    const timers = fakeTimers();
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
      timer: timers.timer,
    });

    // Tick 0 scheduled at currentTime + lookahead (10 + 2/60).
    audio.outputTick({
      stream: hostAStream(1),
      tick: 0,
      outputs: [{ kind: "psg", bytes: [0x90] }],
      complete: false,
    });
    assert.equal(fakeSession.type, "playback");

    // Tick 1 completes the logical stream at 10 + 3/60 > currentTime (10).
    audio.outputTick({
      stream: hostAStream(1),
      tick: 1,
      outputs: [{ kind: "psg", bytes: [0x9f] }],
      complete: true,
    });
    assert.equal(audio.isPlaying, false);
    assert.equal(fakeSession.type, "playback", "scheduled tail has not reached its timestamp yet");
    assert.equal(timers.scheduled.size, 1);

    // Advance context clock past the scheduled tail and fire the release timer.
    ctx.currentTime = 10.1;
    assert.equal(timers.flushNext(), true);
    assert.equal(fakeSession.type, "auto");

    // A new sound arriving before a scheduled tail drains cancels the release timer.
    audio.outputTick({
      stream: hostAStream(2),
      tick: 0,
      outputs: [{ kind: "psg", bytes: [0x90] }],
      complete: true,
    });
    assert.equal(fakeSession.type, "playback");
    assert.equal(timers.scheduled.size, 1);
    audio.outputTick({
      stream: hostAStream(3),
      tick: 0,
      outputs: [{ kind: "psg", bytes: [0x90] }],
      complete: false,
    });
    assert.equal(timers.scheduled.size, 0);
    assert.equal(fakeSession.type, "playback");

    // Pausing during a scheduled tail releases immediately and cancels the timer;
    // unpausing while the tail remains re-acquires playback until the clock advances.
    audio.outputTick({
      stream: hostAStream(3),
      tick: 1,
      outputs: [{ kind: "psg", bytes: [0x9f] }],
      complete: true,
    });
    assert.equal(timers.scheduled.size, 1);
    audio.setPaused(true);
    assert.equal(fakeSession.type, "auto");
    assert.equal(timers.scheduled.size, 0);
    audio.setPaused(false);
    assert.equal(fakeSession.type, "playback");
    assert.equal(timers.scheduled.size, 1);
    ctx.currentTime = 11;
    assert.equal(timers.flushNext(), true);
    assert.equal(fakeSession.type, "auto");

    await audio.close();
  });

  it("releases immediately on mute or stop during a scheduled tail and stays safe when API throws", async () => {
    const fakeSession = { type: "auto" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext();
    const timers = fakeTimers();
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
      timer: timers.timer,
    });

    audio.outputTick({
      stream: hostAStream(1),
      tick: 0,
      outputs: [{ kind: "psg", bytes: [0x90] }],
      complete: true,
    });
    assert.equal(fakeSession.type, "playback");
    assert.equal(timers.scheduled.size, 1);

    // Explicit stop releases immediately and cancels the tail timer.
    audio.stop();
    assert.equal(fakeSession.type, "auto");
    assert.equal(timers.scheduled.size, 0);

    await audio.close();

    // Missing or throwing audioSession API never throws.
    const absent = createAudioSessionCoordinator(() => null);
    absent.acquire("a");
    absent.release("a");

    const throwing = createAudioSessionCoordinator(() => ({
      get type() {
        return "auto";
      },
      set type(_v: string) {
        throw new Error("NotAllowedError");
      },
    }));
    throwing.acquire("a");
    throwing.release("a");
  });

  it("does not claim playback for locked output or silent Studio seek", async () => {
    const writes: string[] = [];
    let currentType = "ambient";
    const fakeSession = {
      get type() {
        return currentType;
      },
      set type(next: string) {
        currentType = next;
        writes.push(next);
      },
    };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);

    // 1) Locked context (never-settling resume) emitting output must not claim playback.
    const lockedCtx = fakeAudioContext("suspended");
    lockedCtx.resume = () => new Promise<void>(() => {});
    const lockedAudio = new AgiAudio({
      contextFactory: () => lockedCtx as unknown as AudioContext,
      audioSession: coordinator,
    });
    lockedAudio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(lockedAudio.isLocked, true);
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, []);

    // Once unlocked to running, the active output acquires playback.
    lockedCtx.fireState("running");
    assert.equal(currentType, "playback");
    assert.deepEqual(writes, ["playback"]);
    await lockedAudio.close();
    assert.equal(currentType, "ambient");

    // 2) Silent paused Studio seek (reconstructTo with all lanes gated) must not claim playback.
    writes.length = 0;
    const seekCtx = fakeAudioContext("running");
    const seekAudio = new AgiAudio({
      contextFactory: () => seekCtx as unknown as AudioContext,
      audioSession: coordinator,
    });
    const audition = new SoundAudition({
      audio: seekAudio,
      acquire: () => ({ release() {} }),
      scheduler: {
        now: () => 0,
        setTimeout: (cb) => {
          cb();
          return 0;
        },
        clearTimeout: () => {},
      },
    });
    audition.setTarget({
      projectId: "p",
      documentId: "sound:1",
      revision: 1,
      profileId: "2.936",
      device: 1,
      payload: Uint8Array.from([
        8, 0, 15, 0, 17, 0, 19, 0, 10, 0, 1, 0x80, 0x90, 255, 255, 255, 255, 255, 255, 255, 255,
      ]),
    });
    seekAudio.setPauseOwner("sound-audition", true);
    await audition.seek(5);
    assert.equal(currentType, "ambient");
    assert.deepEqual(writes, [], "silent paused Studio seek must never touch audioSession.type");
    await audition.close();
  });

  it("reconciles audioSession on lane gate changes and requires an active IIgs voice", async () => {
    const fakeSession = { type: "ambient" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext("running");
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
    });

    // Speaker note rendered while lane 0 is gated stays ambient; ungating acquires playback.
    audio.setLaneAudible(0, false);
    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(fakeSession.type, "ambient", "gated lane must not claim playback");
    audio.setLaneAudible(0, true);
    assert.equal(
      fakeSession.type,
      "playback",
      "ungating programmed speaker note acquires playback",
    );
    audio.setLaneAudible(0, false);
    assert.equal(fakeSession.type, "ambient", "re-gating only active lane releases playback");
    audio.stop();

    // IIgs: bare volume / system-volume with zero active voices must not claim playback.
    audio.output({ kind: "iigs", event: "system-volume", volume: 0xff });
    audio.output({ kind: "iigs", event: "volume", channel: 0, volume: 127 });
    assert.equal(fakeSession.type, "ambient", "bare IIgs volume with no voices stays ambient");

    // Zero-volume note stays ambient until channel volume raises it > 0.
    audio.output({
      kind: "iigs",
      event: "note-on",
      voice: 0,
      channel: 0,
      note: 69,
      volume: 0,
      program: 0,
    });
    assert.equal(fakeSession.type, "ambient", "zero-volume IIgs voice stays ambient");
    audio.output({ kind: "iigs", event: "volume", channel: 0, volume: 100 });
    assert.equal(fakeSession.type, "playback", "raising an active IIgs voice acquires playback");

    // Ending the only active voice releases playback.
    audio.output({ kind: "iigs", event: "note-off", voice: 0 });
    assert.equal(fakeSession.type, "ambient", "stopping the last IIgs voice releases playback");

    await audio.close();
  });

  it("extends scheduledUntil on empty completion packets and reschedules when wall clock runs ahead", async () => {
    const fakeSession = { type: "ambient" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext("running");
    const timers = fakeTimers();
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
      timer: timers.timer,
    });

    // Tick 0 starts a speaker note at 10 + 2/60; audio clock advances to 10.05 before empty tick 5 completes at 10 + 7/60.
    audio.outputTick({
      stream: hostAStream(1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2712 }],
      complete: false,
    });
    assert.equal(fakeSession.type, "playback");
    ctx.currentTime = 10.05;
    audio.outputTick({
      stream: hostAStream(1),
      tick: 5,
      outputs: [],
      complete: true,
    });
    assert.equal(
      fakeSession.type,
      "playback",
      "empty completion packet extends scheduledUntil to the scheduled speaker stop time",
    );
    assert.equal(timers.scheduled.size, 1);

    // Wall clock runs ahead of audio clock (ctx.currentTime still 10.05 < 10 + 7/60) while running.
    assert.equal(timers.flushNext(), true);
    assert.equal(
      fakeSession.type,
      "playback",
      "premature wall-clock wake keeps playback until audio clock reaches scheduledUntil",
    );
    assert.equal(timers.scheduled.size, 1, "tail timer is rescheduled for remaining audio time");

    // Once audio clock passes 10 + 7/60 (~10.117) and timer fires, ambient is restored.
    ctx.currentTime = 10.15;
    assert.equal(timers.flushNext(), true);
    assert.equal(fakeSession.type, "ambient");

    await audio.close();
  });

  it("preserves an unplayed scheduled tail when the timer fires during an interruption", async () => {
    const fakeSession = { type: "ambient" };
    const coordinator = createAudioSessionCoordinator(() => fakeSession);
    const ctx = fakeAudioContext("running");
    const timers = fakeTimers();
    const audio = new AgiAudio({
      contextFactory: () => ctx as unknown as AudioContext,
      audioSession: coordinator,
      timer: timers.timer,
    });

    // Sound completes with scheduled tail at 10 + 3/60 (10.05).
    audio.outputTick({
      stream: hostAStream(1),
      tick: 0,
      outputs: [{ kind: "psg", bytes: [0x90] }],
      complete: false,
    });
    audio.outputTick({
      stream: hostAStream(1),
      tick: 1,
      outputs: [{ kind: "psg", bytes: [0x9f] }],
      complete: true,
    });
    assert.equal(fakeSession.type, "playback");
    assert.equal(timers.scheduled.size, 1);

    // Interruption begins at t=10.01 (before scheduledUntil=10.05) and timer fires.
    ctx.currentTime = 10.01;
    ctx.state = "interrupted";
    assert.equal(timers.flushNext(), true);
    assert.equal(fakeSession.type, "ambient", "interrupted context releases playback");

    // Returning to running while unplayed tail remains re-acquires playback and re-arms timer.
    ctx.fireState("running");
    assert.equal(
      fakeSession.type,
      "playback",
      "unplayed tail re-acquires playback after interrupt",
    );
    assert.equal(timers.scheduled.size, 1);

    // Advancing past scheduledUntil and flushing restores ambient.
    ctx.currentTime = 10.1;
    assert.equal(timers.flushNext(), true);
    assert.equal(fakeSession.type, "ambient");
    await audio.close();
  });

  it("swallows a throwing audioSession getter without escaping or leaving a dangling owner", () => {
    let broken = true;
    const fakeSession = { type: "ambient" };
    const coordinator = createAudioSessionCoordinator(() => {
      if (broken) throw new Error("audioSession getter failed");
      return fakeSession;
    });

    assert.doesNotThrow(() => coordinator.acquire("first"));
    assert.equal(coordinator.activeCount, 0, "failed acquire must not leave a dangling owner");

    broken = false;
    coordinator.acquire("second");
    assert.equal(coordinator.activeCount, 1);
    assert.equal(fakeSession.type, "playback");

    broken = true;
    assert.doesNotThrow(() => coordinator.release("second"));
    assert.equal(coordinator.activeCount, 0);
  });
});
