import { scheduler as testScheduler } from "node:timers/promises";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { AgiAudio } from "../src/audio/AgiAudio.ts";
import { createAudioGestureAdapter, gameplayAudioGesture } from "../src/audio/audioGesture.ts";
import type { SoundStreamId } from "../src/audio/soundTiming.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import type { AiSettingsApi } from "../src/settings/useAiSettings.ts";
import type { ShellBridge } from "../src/shell/shellBridge.ts";
import type { CachedGameMeta } from "../src/project/gameStorage.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("?raw")) return { url: `test-raw:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("test-raw:"))
      return { format: "module", source: 'export default "";', shortCircuit: true };
    return nextLoad(url, context);
  },
});

const { createGameLibrary } = await import("../src/library/useGameLibrary.ts");

const settle = () => testScheduler.yield();

function streamId(namespace: string, generation: number, epoch?: number): SoundStreamId {
  return epoch === undefined ? { namespace, generation } : { namespace, epoch, generation };
}

function mockAudioContext(options?: {
  initialState?: "running" | "suspended" | "interrupted";
  resumeImpl?: () => Promise<void>;
}) {
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const gains: { gain: { value: number; setValueAtTime(v: number, at: number): void } }[] = [];
  const params = () => ({
    value: 0,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime(v: number) {
      this.value = v;
    },
    cancelScheduledValues() {},
  });
  const node = () => ({
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
  });
  const ctx = {
    state: (options?.initialState ?? "suspended") as string,
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    addEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "statechange") listeners.delete(listener);
    },
    resume(): Promise<void> {
      calls.push("resume");
      if (options?.resumeImpl) return options.resumeImpl();
      ctx.state = "running";
      for (const listener of listeners) listener();
      return Promise.resolve();
    },
    suspend(): Promise<void> {
      calls.push("suspend");
      ctx.state = "suspended";
      for (const listener of listeners) listener();
      return Promise.resolve();
    },
    close(): Promise<void> {
      calls.push("close");
      ctx.state = "closed";
      return Promise.resolve();
    },
    createGain: () => {
      const gain = { ...node(), gain: params() };
      gains.push(gain);
      return gain;
    },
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
  return {
    ctx,
    calls,
    gains,
    fireState(next: "running" | "suspended" | "interrupted" | "closed") {
      ctx.state = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("synchronous gesture unlock and non-blocking cold boot", () => {
  it("creates and resumes AudioContext synchronously before any await and hands it off once", () => {
    let created = 0;
    const mock = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => new Promise<void>(() => {}),
    });
    const gesture = createAudioGestureAdapter(() => {
      created++;
      return mock.ctx as unknown as AudioContext;
    });

    assert.equal(gesture.unlock(), true);
    assert.equal(created, 1);
    assert.deepEqual(mock.calls, ["resume"]);

    // A second gesture before AgiAudio loads reuses the same context and retries resume.
    assert.equal(gesture.unlock(), true);
    assert.equal(created, 1);
    assert.deepEqual(mock.calls, ["resume", "resume"]);

    // AgiAudio adopts the prewarmed context without calling resume again.
    const prewarmed = gesture.take();
    assert.ok(prewarmed);
    assert.equal(prewarmed.context, mock.ctx as unknown as AudioContext);
    assert.ok(prewarmed.pendingResume !== null);
    assert.equal(gesture.take(), null, "prewarmed context is handed off at most once");

    const audio = new AgiAudio({ prewarmed });
    assert.deepEqual(mock.calls, ["resume", "resume"]);
    assert.equal(audio.isLocked, true);
  });

  it("completes boot immediately when AudioContext.resume never settles, rejects, or is unavailable", async () => {
    // 1) Never-settling resume promise (iOS Safari non-gesture / cold deep link).
    const hanging = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => new Promise<void>(() => {}),
    });
    const hangingAudio = new AgiAudio({
      contextFactory: () => hanging.ctx as unknown as AudioContext,
    });
    await hangingAudio.resume();
    assert.equal(hangingAudio.isLocked, true);
    assert.deepEqual(hanging.calls, ["resume"]);

    // Later trusted gesture retries even though the first resume never settled.
    let resolveSecond!: () => void;
    hanging.ctx.resume = () => {
      hanging.calls.push("resume-2");
      return new Promise<void>((resolve) => {
        resolveSecond = () => {
          hanging.ctx.state = "running";
          resolve();
        };
      });
    };
    hangingAudio.unlockFromGesture();
    assert.deepEqual(hanging.calls, ["resume", "resume-2"]);
    resolveSecond();
    await settle();
    assert.equal(hangingAudio.isLocked, false);
    await hangingAudio.close();

    // 2) Rejected resume promise.
    const rejecting = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => Promise.reject(new Error("NotAllowedError")),
    });
    const rejectingAudio = new AgiAudio({
      contextFactory: () => rejecting.ctx as unknown as AudioContext,
    });
    await rejectingAudio.resume();
    await settle();
    assert.equal(rejectingAudio.isLocked, true);
    await rejectingAudio.close();

    // 3) AudioContext unavailable (undefined).
    const unavailableGesture = createAudioGestureAdapter(() => null);
    assert.equal(unavailableGesture.unlock(), false);
    assert.equal(unavailableGesture.take(), null);
    const unavailableAudio = new AgiAudio({
      contextFactory: () => null as unknown as AudioContext,
    });
    await unavailableAudio.resume();
    unavailableAudio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(unavailableAudio.isLocked, false);
    await unavailableAudio.close();
  });

  it("reports observable isLocked across suspended, interrupted, paused, muted, and running states", async () => {
    const mock = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => new Promise<void>(() => {}),
    });
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
    });
    assert.equal(audio.isLocked, false, "uninitialized context is not locked");

    audio.output({ kind: "speaker", divisor: 2712 });
    assert.equal(audio.isLocked, true);

    audio.setMuted(true);
    assert.equal(audio.isLocked, false, "muted audio does not report locked");
    audio.setMuted(false);
    assert.equal(audio.isLocked, true);

    audio.setPaused(true);
    assert.equal(audio.isLocked, false, "paused audio does not report locked");
    audio.setPaused(false);
    assert.equal(audio.isLocked, true);

    mock.fireState("running");
    assert.equal(audio.isLocked, false);

    mock.fireState("interrupted");
    assert.equal(audio.isLocked, true, "interrupted unmuted unpaused context reports locked");
    assert.equal(audio.contextState, "interrupted");

    await audio.close();
    assert.equal(audio.isLocked, false);
    assert.equal(audio.contextState, "closed");
  });

  it("suspends a prewarmed context if paused before unlock lands, and ignores settlement after close", async () => {
    let resolvePrewarm!: () => void;
    const mock = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () =>
        new Promise<void>((resolve) => {
          resolvePrewarm = () => {
            mock.ctx.state = "running";
            resolve();
          };
        }),
    });
    const gesture = createAudioGestureAdapter(() => mock.ctx as unknown as AudioContext);
    assert.equal(gesture.unlock(), true);
    const prewarmed = gesture.take();
    assert.ok(prewarmed);

    const audio = new AgiAudio({ prewarmed, paused: true });
    assert.equal(mock.gains[0]!.gain.value, 0, "master gain comes up silent under held pause");
    resolvePrewarm();
    await settle();
    assert.equal(mock.ctx.state, "suspended", "late prewarmed unlock suspends under held pause");
    assert.deepEqual(mock.calls, ["resume", "suspend"]);
    await audio.close();

    // Closing before a prewarmed unlock settles ignores the stale resolution.
    let resolveClosed!: () => void;
    const mock2 = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () =>
        new Promise<void>((resolve) => {
          resolveClosed = resolve;
        }),
    });
    const gesture2 = createAudioGestureAdapter(() => mock2.ctx as unknown as AudioContext);
    gesture2.unlock();
    const audio2 = new AgiAudio({ prewarmed: gesture2.take() });
    await audio2.close();
    resolveClosed();
    await settle();
    assert.equal(audio2.closed, true);
    assert.equal(audio2.contextState, "closed");
    assert.deepEqual(mock2.calls, ["resume", "close"]);
  });

  it("keeps gain silent and re-suspends on spontaneous running while paused with an unresolved resume", async () => {
    const mock = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => new Promise<void>(() => {}),
    });
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
    });
    audio.output({ kind: "speaker", divisor: 2712 });
    assert.deepEqual(mock.calls, ["resume"]);
    audio.setPaused(true);
    assert.equal(mock.gains[0]!.gain.value, 0);

    // WebKit interruption ends or context spontaneously flips to running while paused.
    mock.fireState("interrupted");
    mock.fireState("running");
    assert.equal(mock.gains[0]!.gain.value, 0, "gain remains silenced on spontaneous running");
    assert.equal(mock.ctx.state, "suspended", "spontaneous running re-suspends cleanly");
    assert.deepEqual(mock.calls, ["resume", "suspend"]);
    await audio.close();
  });

  it("delegates subsequent gesture unlocks to the adopted live AgiAudio without creating a second context", () => {
    let created = 0;
    const mock = mockAudioContext({
      initialState: "suspended",
      resumeImpl: () => new Promise<void>(() => {}),
    });
    const gesture = createAudioGestureAdapter(() => {
      created++;
      return mock.ctx as unknown as AudioContext;
    });

    assert.equal(gesture.unlock(), true);
    assert.equal(created, 1);
    const prewarmed = gesture.take();
    assert.ok(prewarmed);
    const audio = new AgiAudio({ prewarmed });
    const detach = gesture.attach(() => audio.unlockFromGesture());

    // A later Home tap delegates to the existing AgiAudio instead of creating a second AudioContext.
    assert.equal(gesture.unlock(), true);
    assert.equal(created, 1);
    assert.deepEqual(mock.calls, ["resume", "resume"]);

    // Calling the returned detach callback tears down delegation (e.g. hot-reload / remount).
    assert.equal(typeof detach, "function");
    detach();
    assert.equal(gesture.unlock(), true);
    assert.equal(created, 2, "after detach, unlock no longer targets the old closed instance");
  });

  it("triggers synchronous gesture unlock in onPlayLibraryGame and playCatalogGame before async awaits", async (t) => {
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => store.clear(),
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
          return store.size;
        },
      },
    });
    t.after(() => {
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    });

    const events: string[] = [];
    const unlocker = () => {
      events.push("gesture-unlock");
    };
    const detachUnlocker = gameplayAudioGesture.attach(unlocker);
    t.after(() => detachUnlocker());
    const bindGate = Promise.withResolvers<null>();
    const engine = {
      state: {
        paused: false,
        installedGames: [],
        phase: "idle",
        error: "",
        powerUp: { busy: false },
      },
      resumeAudio: async () => {
        events.push("resumeAudio");
      },
      bootGame: async () => {},
      bootAuthoredGame: async () => {},
      resumeFromRecord: async () => false,
      startOver: async () => {},
      currentGame: () => null,
      getBootedGame: () => null,
      flushAutosave: async () => {},
      exportCurrentGame: async () => null,
    } as unknown as EngineApi;
    const ai = {
      llmConfig: () => ({}),
      openAiSettings: () => {},
      aiConfigured: { value: false },
    } as unknown as AiSettingsApi;
    const bridge = {} as ShellBridge;
    const lib = createGameLibrary(engine, ai, bridge, {
      bindSavedProgressTarget: async () => {
        events.push("bindSaved");
        return bindGate.promise;
      },
    });
    const fakeGame = {
      projectId: "proj-sync-unlock" as ProjectId,
      title: "Sync Test",
      savedAt: 0,
    } as unknown as CachedGameMeta;

    const playing = lib.onPlayLibraryGame(fakeGame);
    // Before bindSaved resolves, synchronous gesture unlock must already have run.
    assert.equal(events[0], "gesture-unlock");
    assert.equal(events[1], "bindSaved");
    bindGate.resolve(null);
    await playing;

    // Also verify playCatalogGame unlocks synchronously before loadCatalogOpening awaits.
    events.length = 0;
    const entry = lib.catalogEntries.value[0];
    assert.ok(entry);
    const catalogRun = lib.playCatalogGame(entry.id);
    assert.equal(events[0], "gesture-unlock");
    await catalogRun.catch(() => {});
  });
});

describe("bounded stream retirement and old-host fencing", () => {
  it("explicit host binding fences an out-of-order frame from the prior host epoch", async () => {
    const mock = mockAudioContext({ initialState: "running" });
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
    });

    audio.bindStreamNamespace({ namespace: "worker", epoch: 1 });
    audio.outputTick({
      stream: streamId("worker", 1, 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2712 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);

    audio.bindStreamNamespace({ namespace: "worker", epoch: 2 });
    const gainsBeforeStale = mock.gains.length;
    audio.outputTick({
      stream: streamId("worker", 2, 1),
      tick: 1,
      outputs: [{ kind: "speaker", divisor: 1500 }],
      complete: false,
    });
    assert.equal(mock.gains.length, gainsBeforeStale, "the prior host epoch cannot reclaim audio");
    assert.equal(audio.isPlaying, false);

    audio.outputTick({
      stream: streamId("worker", 1, 2),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1200 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true, "the bound host epoch plays cleanly");
    assert.ok(mock.gains.length > gainsBeforeStale);

    await audio.close();
  });

  it("fences older stream generations across thousands of cues and 1000 host replacements in O(1) space", async () => {
    const mock = mockAudioContext({ initialState: "running" });
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
    });

    for (let gen = 1; gen <= 1500; gen++) {
      audio.outputTick({
        stream: streamId("host-alpha", gen),
        tick: 0,
        outputs: [{ kind: "speaker", divisor: 2712 }],
        complete: true,
      });
    }

    const gainsBefore = mock.gains.length;
    // Early generation 1 and recent generation 1500 must both stay fenced.
    audio.outputTick({
      stream: streamId("host-alpha", 1),
      tick: 1,
      outputs: [{ kind: "speaker", divisor: 1356 }],
      complete: false,
    });
    audio.outputTick({
      stream: streamId("host-alpha", 1500),
      tick: 1,
      outputs: [{ kind: "speaker", divisor: 1356 }],
      complete: false,
    });
    assert.equal(mock.gains.length, gainsBefore);
    assert.equal(audio.isPlaying, false);

    // Next generation on the same host is accepted.
    audio.outputTick({
      stream: streamId("host-alpha", 1501),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1356 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);
    assert.ok(mock.gains.length > gainsBefore);

    // 1,000 distinct host replacements via stop() boundary must stay O(1) and fence all old hosts,
    // including stale packets arriving right after stop() before the next host starts.
    for (let host = 1; host <= 1000; host++) {
      audio.stop();
      audio.outputTick({
        stream: streamId("host", 1, host),
        tick: 0,
        outputs: [{ kind: "speaker", divisor: 2000 }],
        complete: true,
      });
    }
    audio.stop();
    const gainsAfterStop = mock.gains.length;
    for (const stale of [
      streamId("host", 1, 1),
      streamId("host", 99, 500),
      streamId("host", 2, 999),
      streamId("host", 1, 1000),
    ]) {
      audio.outputTick({
        stream: stale,
        tick: 0,
        outputs: [{ kind: "speaker", divisor: 1000 }],
        complete: false,
      });
    }
    assert.equal(mock.gains.length, gainsAfterStop, "stale hosts cannot reclaim after stop()");
    assert.equal(audio.isPlaying, false);

    // The next monotonic host epoch plays cleanly.
    audio.outputTick({
      stream: streamId("host", 1, 1001),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1000 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);
    assert.ok(mock.gains.length > gainsAfterStop);

    // Verify no growing namespace/stream sets exist on the instance.
    audio.stop();
    const nonEmptySetsAfterStop = Object.values(audio as unknown as Record<string, unknown>).filter(
      (value) => value instanceof Set && value.size > 0,
    );
    assert.equal(nonEmptySetsAfterStop.length, 0);

    await audio.close();
  });

  it("drops stale A:1 after A:1 -> stop -> B:1 -> stop -> stale A:1 -> C:1 and plays C:1", async () => {
    const mock = mockAudioContext({ initialState: "running" });
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
    });

    // Opaque namespace handoff sequence: A:1 -> stop -> B:1 -> stop -> stale A:1 -> C:1.
    audio.outputTick({
      stream: streamId("A", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2712 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);
    audio.stop();

    audio.outputTick({
      stream: streamId("B", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2000 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);
    audio.stop();

    const gainsBeforeStale = mock.gains.length;
    audio.outputTick({
      stream: streamId("A", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1500 }],
      complete: false,
    });
    assert.equal(mock.gains.length, gainsBeforeStale, "stale A:1 must not reclaim after B -> stop");
    assert.equal(audio.isPlaying, false);

    audio.outputTick({
      stream: streamId("C", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1200 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true, "C:1 plays cleanly after stale A:1 is dropped");
    assert.ok(mock.gains.length > gainsBeforeStale);

    // Explicit host namespace binding fences arbitrary older namespaces even across many swaps.
    audio.bindStreamNamespace({ namespace: "host-x" });
    audio.outputTick({
      stream: streamId("host-x", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2000 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);
    audio.bindStreamNamespace({ namespace: "host-y" });
    audio.bindStreamNamespace({ namespace: "host-z" });
    const gainsBeforeBoundStale = mock.gains.length;
    audio.outputTick({
      stream: streamId("host-x", 2),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1000 }],
      complete: false,
    });
    audio.outputTick({
      stream: streamId("host-y", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1000 }],
      complete: false,
    });
    assert.equal(mock.gains.length, gainsBeforeBoundStale);
    assert.equal(audio.isPlaying, false);
    audio.outputTick({
      stream: streamId("host-z", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 1000 }],
      complete: false,
    });
    assert.equal(audio.isPlaying, true);

    await audio.close();
  });

  it("L08: setVolume(0) releases the audio session claim and raising volume re-acquires it", async () => {
    const mock = mockAudioContext({ initialState: "running" });
    const activeOwners = new Set<string>();
    const audioSession = {
      get activeCount() {
        return activeOwners.size;
      },
      acquire(owner: string) {
        activeOwners.add(owner);
      },
      release(owner: string) {
        activeOwners.delete(owner);
      },
    };
    const audio = new AgiAudio({
      contextFactory: () => mock.ctx as unknown as AudioContext,
      audioSession,
    });
    audio.outputTick({
      stream: streamId("s", 1),
      tick: 0,
      outputs: [{ kind: "speaker", divisor: 2000 }],
      complete: false,
    });
    assert.equal(activeOwners.size, 1, "audible playback claims the audio session");

    audio.setVolume(0);
    assert.equal(activeOwners.size, 0, "zero volume releases the audio session");

    audio.setVolume(0.5);
    assert.equal(activeOwners.size, 1, "restoring audible volume re-acquires the audio session");

    await audio.close();
  });
});
