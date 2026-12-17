import assert from "node:assert/strict";
import { test } from "node:test";
import { effectScope, nextTick, ref, shallowRef } from "vue";
import { createInspector } from "../src/inspector/useInspector.ts";
import type { DebugEvent, DebugViewMode } from "../src/inspector/debugView.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import type { Frame } from "../src/project/gameTypes.ts";

type EngineStateReport = NonNullable<Awaited<ReturnType<EngineApi["readEngineState"]>>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stateReport(room: number): EngineStateReport {
  const vars = new Array<number>(256).fill(0);
  vars[0] = room;
  return {
    vars,
    flags: new Array<number>(256).fill(0),
    horizon: 36,
    priorityBase: 48,
    patchGeneration: 1,
    room,
    egoX: 80,
    egoY: 120,
    egoDirection: 0,
  } as EngineStateReport;
}

function makeEvent(seq: number): DebugEvent {
  return { seq, cycle: seq, kind: "var", index: 0, from: seq - 1, to: seq };
}

function createHarness(
  overrides: Partial<
    Pick<
      EngineApi,
      "state" | "setDebugConsumer" | "readEngineState" | "debugEventsSince" | "debugWrite"
    >
  > = {},
) {
  const debugOpen = ref(false);
  const debugViewMode = ref<DebugViewMode>("visual");
  const debugFrame = shallowRef<Frame | null>(null);
  const engine: Pick<
    EngineApi,
    "state" | "setDebugConsumer" | "readEngineState" | "debugEventsSince" | "debugWrite"
  > = {
    state: {
      debugChannels: {
        overlay: false,
        inspect: false,
        trace: false,
        exploded: false,
        dock: false,
      },
    } as unknown as EngineApi["state"],
    setDebugConsumer: async () => {},
    readEngineState: async () => stateReport(1),
    debugEventsSince: async () => ({ events: [], latestSeq: 0 }),
    debugWrite: async () => ({}),
    ...overrides,
  };
  const presentation = {
    debugOpen,
    debugViewMode,
    debugFrame,
    setExplodedMode: () => {},
    repaint: () => {},
  };
  const inspector = createInspector(engine, presentation);
  return { inspector, debugOpen, debugViewMode, debugFrame };
}

test("closing and reopening the inspector ignores stale in-flight polls and refetches from seq 0", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  const requestedSince: number[] = [];
  const poll1Events = deferred<Record<string, unknown>>();
  const poll2Events = deferred<Record<string, unknown>>();
  const poll3Events = deferred<Record<string, unknown>>();
  const pendingState = deferred<EngineStateReport | null>();
  let stateCall = 0;

  const { inspector, debugOpen } = createHarness({
    readEngineState: () => {
      stateCall++;
      if (stateCall === 2) return pendingState.promise;
      return Promise.resolve(stateReport(stateCall));
    },
    debugEventsSince: (since) => {
      requestedSince.push(since);
      if (requestedSince.length === 1) return poll1Events.promise;
      if (requestedSince.length === 2) return poll2Events.promise;
      return poll3Events.promise;
    },
  });
  t.after(() => {
    debugOpen.value = false;
  });

  // 1. Open inspector: poll1 asks since 0 and receives seq 1..8.
  debugOpen.value = true;
  await nextTick();
  assert.deepEqual(requestedSince, [0]);
  poll1Events.resolve({
    events: [1, 2, 3, 4, 5, 6, 7, 8].map(makeEvent),
    latestSeq: 8,
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(inspector.events.value.length, 8);

  // 2. 500ms tick starts poll2 (in-flight since 8) and a slow pollState.
  t.mock.timers.tick(500);
  assert.deepEqual(requestedSince, [0, 8]);

  // 3. Close inspector while poll2 and stateCall 2 are still in-flight.
  debugOpen.value = false;
  await nextTick();
  assert.deepEqual([...inspector.events.value], []);
  assert.equal(inspector.report.value, undefined);

  // 4. Stale poll2 and stateCall 2 resolve after close: must be ignored.
  poll2Events.resolve({ events: [makeEvent(9)], latestSeq: 9 });
  pendingState.resolve(stateReport(99));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([...inspector.events.value], []);
  assert.equal(inspector.report.value, undefined);

  // 5. Reopen inspector: must ask from seq 0 (not 9) and repopulate seq 1..8.
  debugOpen.value = true;
  await nextTick();
  assert.deepEqual(requestedSince, [0, 8, 0]);
  poll3Events.resolve({
    events: [1, 2, 3, 4, 5, 6, 7, 8].map(makeEvent),
    latestSeq: 8,
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
    inspector.events.value.map((e) => e.seq),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
});

test("in-flight event poll skips overlapping ticks and still deduplicates replayed entries", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  const pollA = deferred<Record<string, unknown>>();
  const pollB = deferred<Record<string, unknown>>();
  const requestedSince: number[] = [];

  const { inspector, debugOpen } = createHarness({
    debugEventsSince: (since) => {
      requestedSince.push(since);
      return requestedSince.length === 1 ? pollA.promise : pollB.promise;
    },
  });
  t.after(() => {
    debugOpen.value = false;
  });

  debugOpen.value = true;
  await nextTick();
  // Second tick fires while pollA is still in-flight: must not launch a duplicate request.
  t.mock.timers.tick(500);
  assert.deepEqual(requestedSince, [0]);

  pollA.resolve({ events: [1, 2, 3].map(makeEvent), latestSeq: 3 });
  await Promise.resolve();
  await Promise.resolve();

  // Next tick polls from seq 3; even if the worker replays seq 3, events stay deduplicated.
  t.mock.timers.tick(500);
  assert.deepEqual(requestedSince, [0, 3]);
  pollB.resolve({ events: [3, 4].map(makeEvent), latestSeq: 4 });
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(
    inspector.events.value.map((e) => e.seq),
    [1, 2, 3, 4],
  );
});

test("inspector recovers from transient poll failures, resets on worker restart, preserves newer var edits, and stops on scope dispose", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  let stateCalls = 0;
  let eventCalls = 0;
  const writeDeferred = deferred<Record<string, unknown>>();
  const scope = effectScope();
  let harness!: ReturnType<typeof createHarness>;
  scope.run(() => {
    harness = createHarness({
      readEngineState: () => {
        stateCalls++;
        if (stateCalls === 1) return Promise.reject(new Error("worker busy"));
        return Promise.resolve(stateReport(stateCalls));
      },
      debugEventsSince: () => {
        eventCalls++;
        if (eventCalls === 1) return Promise.reject(new Error("worker timeout"));
        if (eventCalls === 2) return Promise.resolve({ events: [makeEvent(5)], latestSeq: 5 });
        // Simulate worker restart where latestSeq regresses below 5.
        return Promise.resolve({ events: [makeEvent(1)], latestSeq: 1 });
      },
      debugWrite: () => writeDeferred.promise,
    });
  });

  harness.debugOpen.value = true;
  await nextTick();
  await Promise.resolve();
  await Promise.resolve();

  // First tick rejected transiently; timer must stay alive and succeed on next tick.
  t.mock.timers.tick(500);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(harness.inspector.report.value?.room, 2);
  assert.deepEqual(
    harness.inspector.events.value.map((e) => e.seq),
    [5],
  );

  // Worker restart resets sequence cursor and event log cleanly.
  t.mock.timers.tick(500);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
    harness.inspector.events.value.map((e) => e.seq),
    [1],
  );

  // applyVar must not clobber a newer varEdit opened while debugWrite is awaiting.
  const firstEdit = { index: 1, text: "42" };
  harness.inspector.varEdit.value = firstEdit;
  const applyPromise = harness.inspector.applyVar();
  const secondEdit = { index: 2, text: "99" };
  harness.inspector.varEdit.value = secondEdit;
  writeDeferred.resolve({});
  await applyPromise;
  assert.deepEqual(harness.inspector.varEdit.value, secondEdit);

  // Disposing the owning scope stops polling cleanly.
  const callsBeforeDispose = stateCalls;
  scope.stop();
  t.mock.timers.tick(2000);
  assert.equal(stateCalls, callsBeforeDispose);
});
