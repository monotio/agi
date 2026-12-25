import { scheduler as testScheduler } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { useWorkerLink, type WorkerOutboundHandlers } from "../src/engine/useWorkerLink.ts";
import type {
  WorkerInbound,
  WorkerOutbound,
  WorkerQueryPayload,
  WorkerQueryType,
} from "../src/worker/workerProtocol.ts";
import type { EngineState, TextHook } from "../src/engine/useEngineTypes.ts";
import type { AgiAudio } from "../src/audio/AgiAudio.ts";
import type { ReplayObservation } from "../src/walkthrough/replay.ts";
import type { BootedGame } from "../src/project/gameTypes.ts";
import { installedProgressLocator } from "../src/project/progressTarget.ts";
import { bytesToBase64 } from "../src/project/bytes.ts";
import { testRevision } from "./identity.ts";
import { loadAppearance } from "../src/render/appearance.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";
// These synchronous state-machine tests begin after platform assets are ready.
await loadAppearance("iigs-1.014");

/**
 * The outbound dispatch table is a required mapped type — a WorkerOutbound
 * member without a handler is a compile error, not a dropped message. This
 * suite delivers every member once through a fake worker and asserts it
 * reached its documented effect, plus the query correlation, stale-session
 * and replacement guards.
 */
const OUTBOUND_TYPES = [
  "missedSentence",
  "gameInspection",
  "gameInspectionError",
  "paused",
  "hostRequest",
  "interactionCancelled",
  "replay",
  "error",
  "frames",
  "engineState",
  "objects",
  "debugWritten",
  "playedHere",
  "debugEvents",
  "debugTrace",
  "debugAttached",
  "debugAck",
  "debugError",
  "debugConfigured",
  "debugInspection",
  "debugEvaluation",
  "debugSetValuesAck",
  "debugStopped",
  "debugDetached",
  "debugSessionReset",
  "debugAnswerReady",
  "debugLog",
  "debugAudio",
  "checkpoint",
  "recordingStarted",
  "recordingStopped",
  "recordingReset",
  "previewUpdateResult",
  "previewUpdateStatus",
  "exportFiles",
  "savExported",
  "savImported",
  "restored",
  "booted",
  "projectPlayed",
  "projectCreated",
  "roomTransition",
  "flushed",
  "metadataPatched",
  "patched",
  "frame",
  "trace",
  "print",
  "status",
  "shake",
  "showObj",
  "autosave",
  "historyBatch",
  "historyView",
  "historyRetained",
  "historyEnded",
  "historyRecovery",
  "historyTaken",
  "historyViewRestored",
  "controls",
  "inputEdit",
  "cycle",
  "waitingForKey",
  "repeatingLogic",
  "soundEnabled",
  "sound",
  "soundOutput",
  "soundTick",
  "soundPaused",
  "stopSound",
  "quit",
  "log",
] as const;

// Compile-time exhaustiveness: a protocol member missing from (or extra in)
// this list fails `npm run check` here.
type AssertNever<T extends never> = T;
type _Missing = AssertNever<Exclude<WorkerOutbound["type"], (typeof OUTBOUND_TYPES)[number]>>;
type _Extra = AssertNever<Exclude<(typeof OUTBOUND_TYPES)[number], WorkerOutbound["type"]>>;

// Negative type fixture: the dispatch map is required, so a table missing a
// member must not compile. If the map regresses to optional handlers this
// assignment becomes legal and the directive itself fails the typecheck.
// @ts-expect-error — "quit" is unhandled
const _missingQuit: WorkerOutboundHandlers = {} as Omit<WorkerOutboundHandlers, "quit">;

function fakeWorker() {
  const posted: unknown[] = [];
  return {
    posted,
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    postMessage(msg: unknown) {
      posted.push(msg);
    },
    terminate() {},
  };
}
type FakeWorker = ReturnType<typeof fakeWorker>;

function fakeState(): EngineState {
  return {
    controls: [],
    agentLog: [],
    rows: [],
    powerUp: { messages: [] },
    walkthrough: {},
    debugTrace: [],
    debugTraceDropped: 0,
    debugObjects: [],
    roomJournal: [],
    gameEdit: null,
    prompt: null,
  } as unknown as EngineState;
}

function fakeHook(): TextHook {
  return {
    rows: [],
    modal: null,
    textMode: false,
    profile: null,
    paused: false,
    cycle: 0,
    frame: 0,
    autosave: -1,
    room: 0,
    egoX: 0,
    egoY: 0,
  };
}

function makeLink(over: { getBootedGame?: () => BootedGame | null } = {}) {
  const state = fakeState();
  const hook = fakeHook();
  const audioCalls: string[] = [];
  const audio = {
    setMuted: () => audioCalls.push("setMuted"),
    setPaused: () => audioCalls.push("setPaused"),
    setPauseOwner: (owner: string, paused: boolean) =>
      audioCalls.push(`pauseOwner:${owner}:${paused}`),
    setMode: (mode: string) => audioCalls.push(`setMode:${mode}`),
    bindStreamNamespace: () => audioCalls.push("bindStreamNamespace"),
    stop: () => audioCalls.push("stop"),
    finishSound: () => audioCalls.push("finishSound"),
    output: () => audioCalls.push("output"),
    outputTick: () => audioCalls.push("outputTick"),
  } as unknown as AgiAudio;
  const depCalls: string[] = [];
  const logged: string[] = [];
  const frames: unknown[] = [];
  const driver = { latest: null as ReplayObservation | null };
  const link = useWorkerLink({
    state,
    hook,
    audio,
    onFrame: (f) => frames.push(f),
    logAgent: (kind, text) => logged.push(`${kind}:${text}`),
    getBootedGame: over.getBootedGame ?? (() => null),
    getActiveWalkthroughSession: () => 7,
    observationListeners: new Set(),
  });
  Object.assign(link.deps, {
    resetScreenState: () => depCalls.push("resetScreenState"),
    cancelPrompt: () => depCalls.push("cancelPrompt"),
    handleAutosave: () => depCalls.push("autosave"),
    handleHistoryBatch: async () => {
      depCalls.push("historyBatch");
      return true;
    },
    handleHistoryView: () => depCalls.push("historyView"),
    handleFlushed: () => depCalls.push("flushed"),
    handleRestored: () => depCalls.push("restored"),
    handleSaveSlotRequest: () => "ok",
    handlePromptRequest: async () => "42",
    handleRoomAuthoring: async () => "done",
    getAgentSession: () => null,
    getReplayDriver: () => driver,
    gameQuit: () => depCalls.push("gameQuit"),
    handleDebugEvent: (msg: { type: string }) => depCalls.push(`debugEvent:${msg.type}`),
  });
  return { link, state, hook, audioCalls, depCalls, logged, frames, driver };
}

function deliver(w: FakeWorker, msg: WorkerOutbound): void {
  w.onmessage!({ data: msg });
}

test("typing in the new room keeps the whole command when an older parser update arrives", () => {
  const { ctx, presentation } = workerHarness(
    gameContainer([
      "if (v0 == 0) { new.room(1); } call.v(v0); return;",
      'display(10,4,"Press any key"); if (have.key()) { new.room(2); } return;',
      'accept.input(); display(0,0,"Playing"); if (v19 == 27) { cancel.line(); } return;',
    ]),
  );
  const { link, state } = makeLink();
  const worker = fakeWorker();
  link.wireWorker(worker as unknown as Worker);
  const tick = () => ctx.fns.stepHostTick(0, { cycle: true });
  tick();
  onWorkerMessage(ctx, { type: "key", code: 13 });
  tick();
  assert.equal(ctx.run.engine!.vars[0], 2);

  // The title-mode keys already reached the worker, but their parser update
  // is still in flight when the browser edits the command in the new room.
  onWorkerMessage(ctx, { type: "key", code: 108 });
  onWorkerMessage(ctx, { type: "key", code: 111 });
  tick();
  const delayed = presentation.findLast((msg) => msg.type === "inputEdit");
  assert.equal(delayed?.text, "lo");

  link.sendEdit("look");
  onWorkerMessage(ctx, worker.posted.at(-1) as WorkerInbound);
  assert.equal(ctx.run.engine!.inputEdit, "look");
  deliver(worker, delayed);
  assert.equal(state.gameEdit, null, "the older edit must leave the browser draft alone");

  onWorkerMessage(ctx, { type: "key", code: 27 });
  tick();
  const cleared = presentation.findLast((msg) => msg.type === "inputEdit");
  assert.equal(cleared?.text, "");
  deliver(worker, cleared);
  assert.deepEqual(state.gameEdit, { text: "" }, "a current cancel.line clears the draft");
});

test("restoring with an empty command clears the previous run's draft on the first frame", () => {
  const game = gameContainer(
    ["if (isset(f5)) { load.pic(0); draw.pic(0); show.pic(); accept.input(); } return;"],
    (container) => container.putResource("picture", 0, Uint8Array.of(0xff)),
  );
  const { ctx, control, presentation } = workerHarness(game);
  ctx.fns.stepHostTick(0, { cycle: true });
  const image = ctx.run.engine!.recordingImage(true);
  assert.ok(image);

  onWorkerMessage(ctx, { type: "edit", text: "look", revision: 1 });
  assert.equal(ctx.run.engine!.inputEdit, "look");
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(game.files),
    words: [],
    profile: "2.936",
    restoreImage: bytesToBase64(image),
  });
  ctx.fns.stopTimers();
  assert.ok(control.some((msg) => msg.type === "restored" && msg.ok));
  const afterRestore = presentation.length;
  ctx.fns.stepHostTick(0, { cycle: true });
  assert.equal(ctx.run.engine!.inputEdit, "");
  assert.deepEqual(
    presentation.slice(afterRestore).find((msg) => msg.type === "inputEdit"),
    { type: "inputEdit", text: "", revision: 1 },
    "the restored blank line must reach the browser's draft",
  );
});

test("entering the generated room clears its overlay before returning to an earlier room", () => {
  const { link, state } = makeLink();
  const worker = fakeWorker();
  link.wireWorker(worker as unknown as Worker);
  state.roomGeneration = { room: 2, busy: false, error: "", feedStartSeq: 1 };
  const transition: Extract<WorkerOutbound, { type: "roomTransition" }> = {
    type: "roomTransition",
    from: 1,
    to: 2,
    cycle: 10,
    seq: 1,
    cause: "logic",
    patchGeneration: 1,
    scoreDelta: 0,
    gained: [],
    lost: [],
  };
  deliver(worker, { ...transition, to: 3 });
  assert.equal(state.roomGeneration.room, 2, "another room does not confirm this generation");
  deliver(worker, transition);
  assert.equal(state.roomGeneration, null);
  deliver(worker, { ...transition, from: 2, to: 1, cycle: 11 });
  assert.equal(state.roomGeneration, null, "returning does not reopen room generation");
});

function fakeObservation(over: Partial<ReplayObservation> = {}): ReplayObservation {
  return {
    sessionId: 0,
    revision: 1,
    cycle: 3,
    blocked: null,
    rows: [],
    state: {
      inputEnabled: true,
      inputReady: true,
      modalKind: null,
      room: 1,
      egoX: 0,
      egoY: 0,
    },
    ...over,
  } as unknown as ReplayObservation;
}

/** Start a query, then answer it through the wire with the captured id. */
async function roundTrip<K extends WorkerQueryType>(
  link: ReturnType<typeof useWorkerLink>,
  w: FakeWorker,
  type: K,
  reply: WorkerOutbound,
  extra?: Record<string, unknown>,
): Promise<WorkerQueryPayload[K]> {
  const pending = link.query(type, extra);
  const sent = w.posted.at(-1) as { type: string; id: number };
  assert.equal(sent.type, type);
  deliver(w, { ...reply, id: sent.id } as WorkerOutbound);
  return pending;
}

test("every WorkerOutbound member reaches its handler once", async () => {
  const { link, state, hook, audioCalls, depCalls, logged, frames, driver } = makeLink();
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);

  for (const type of OUTBOUND_TYPES) {
    depCalls.length = 0;
    audioCalls.length = 0;
    switch (type) {
      case "gameInspection":
        deliver(w, {
          type,
          result: {
            rgba: new Uint8ClampedArray(4),
            rows: [],
            status: "needs-input",
            message: "",
            profile: "2.936",
            kind: "binary",
            build: undefined,
          },
        });
        break; // dedicated preview workers only — a game session deliberately ignores it.
      case "gameInspectionError":
        deliver(w, { type, error: "preview failed" });
        break; // dedicated preview workers only — a game session deliberately ignores it.
      case "missedSentence": {
        let observed = "";
        link.deps.missedSentence = (message) => {
          observed = message.text;
        };
        deliver(w, { type, text: "sit", room: 1, unknown: "sit" });
        assert.equal(observed, "sit");
        break;
      }
      case "paused":
        deliver(w, { type, paused: true, cycle: 42 });
        assert.equal(hook.paused, true);
        assert.equal(hook.cycle, 42);
        break;
      case "hostRequest": {
        deliver(w, { type, generation: 1, id: 9, op: "getnum", context: {} });
        await testScheduler.yield();
        const answer = w.posted.find((m) => (m as { type: string }).type === "hostAnswer");
        assert.ok(answer, "hostRequest must post a hostAnswer");
        break;
      }
      case "interactionCancelled":
        link.deps.handlePromptRequest = () => new Promise<string>(() => {});
        deliver(w, { type: "hostRequest", generation: 1, id: 1, op: "getnum", context: {} });
        deliver(w, { type, generation: 1, id: 1, op: "getnum" });
        assert.ok(depCalls.includes("cancelPrompt"));
        break;
      case "replay": {
        const obs = fakeObservation();
        deliver(w, { type, sessionId: 0, id: null, observation: obs });
        assert.equal(driver.latest, obs);
        assert.equal(state.modal, null);
        break;
      }
      case "error":
        deliver(w, { type, message: "boom" });
        assert.equal(state.phase, "error");
        assert.equal(state.error, "boom");
        break;
      case "frames":
        await roundTrip(link, w, "frames", { type, id: 0, source: "recent", frames: [] });
        break;
      case "engineState": {
        const r = await roundTrip(link, w, "state", {
          type,
          id: 0,
          state: { room: 5 } as never,
        });
        assert.deepEqual(r, { room: 5 });
        break;
      }
      case "objects": {
        const r = await roundTrip(link, w, "objects", {
          type,
          id: 0,
          objects: [{ num: 3 }] as never,
        });
        assert.deepEqual(r, [{ num: 3 }]);
        break;
      }
      case "debugWritten":
        await roundTrip(link, w, "debugWrite", { type, id: 0 });
        break;
      case "playedHere": {
        const r = await roundTrip(link, w, "playHere", {
          type,
          id: 0,
          ok: true,
          room: 2,
          x: 30,
          y: 140,
        });
        assert.equal((r as { room: number }).room, 2);
        break;
      }
      case "debugEvents": {
        const r = await roundTrip(link, w, "debugEvents", {
          type,
          id: 0,
          cycle: 1,
          latestSeq: 2,
          events: [],
        });
        assert.equal((r as { latestSeq: number }).latestSeq, 2);
        break;
      }
      case "debugTrace": {
        const r = await roundTrip(link, w, "debugTrace", {
          type,
          id: 0,
          cycle: 1,
          latestSeq: 2,
          records: [],
        });
        assert.equal((r as { cycle: number }).cycle, 1);
        break;
      }
      case "debugAttached": {
        const r = await roundTrip(link, w, "debugAttach", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
        });
        assert.equal((r as { epoch: number }).epoch, 3);
        break;
      }
      case "debugAck": {
        const r = await roundTrip(link, w, "debugPause", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
        });
        assert.equal((r as { epoch: number }).epoch, 3);
        break;
      }
      case "debugError": {
        // A structured refusal settles the query rejected, never resolved.
        const pending = link.query("debugPause", { epoch: 3 });
        const sent = w.posted.at(-1) as { id: number };
        deliver(w, {
          type,
          id: sent.id,
          epoch: 3,
          buildId: "b1",
          code: "staleEpoch",
          error: "stale epoch",
        });
        await assert.rejects(pending, /stale epoch/);
        break;
      }
      case "debugConfigured": {
        const r = await roundTrip(link, w, "debugConfigure", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
          revision: 2,
          breakpoints: [],
          watchpoints: [],
        });
        assert.equal((r as { revision: number }).revision, 2);
        break;
      }
      case "debugInspection": {
        const r = await roundTrip(link, w, "debugInspect", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
          stopId: 1,
          section: "state",
          data: { room: 4 },
        });
        assert.equal((r as { stopId: number }).stopId, 1);
        break;
      }
      case "debugEvaluation": {
        const r = await roundTrip(link, w, "debugEvaluate", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
          stopId: 1,
          ok: true,
          value: 7,
        });
        assert.equal((r as { value: number }).value, 7);
        break;
      }
      case "debugSetValuesAck": {
        const r = await roundTrip(link, w, "debugSetValues", {
          type,
          id: 0,
          epoch: 3,
          buildId: "b1",
          stopId: 2,
        });
        assert.equal((r as { stopId: number }).stopId, 2);
        break;
      }
      case "debugStopped":
        deliver(w, {
          type,
          epoch: 3,
          buildId: "b1",
          stopId: 5,
          boundarySeq: 12,
          cause: { type: "wait", wait: "idle" },
          location: null,
          wait: "idle",
          reasons: [{ kind: "pause" }],
          state: {} as never,
          answerReady: [],
        });
        assert.ok(depCalls.includes("debugEvent:debugStopped"));
        break;
      case "debugDetached":
        // A detach from the owning epoch lifts the debugger audio hold.
        deliver(w, { type: "debugAudio", paused: true, epoch: 3 });
        assert.ok(audioCalls.includes("pauseOwner:debugger:true"));
        deliver(w, { type, epoch: 3, buildId: "b1", reason: "detach" });
        assert.ok(audioCalls.includes("pauseOwner:debugger:false"));
        assert.ok(depCalls.includes("debugEvent:debugDetached"));
        break;
      case "debugSessionReset":
        deliver(w, { type, epoch: 4, buildId: "b2", breakpoints: [], watchpoints: [] });
        assert.ok(depCalls.includes("debugEvent:debugSessionReset"));
        break;
      case "debugAnswerReady":
        deliver(w, { type, epoch: 3, stopId: 5, id: 11, op: "getnum" });
        assert.ok(depCalls.includes("debugEvent:debugAnswerReady"));
        break;
      case "debugLog":
        deliver(w, { type, epoch: 3, sequence: 2, breakpoint: "bp1", text: "hit" });
        assert.ok(depCalls.includes("debugEvent:debugLog"));
        break;
      case "debugAudio":
        deliver(w, { type, paused: true, epoch: 3 });
        assert.ok(audioCalls.includes("pauseOwner:debugger:true"));
        deliver(w, { type, paused: false, epoch: 3 });
        assert.ok(audioCalls.includes("pauseOwner:debugger:false"));
        // A stale epoch's release must not lift the current hold.
        audioCalls.length = 0;
        deliver(w, { type, paused: true, epoch: 4 });
        deliver(w, { type, paused: false, epoch: 3 });
        assert.ok(!audioCalls.includes("pauseOwner:debugger:false"));
        break;
      case "checkpoint": {
        // A checkpoint reply must settle the query — before the exhaustive
        // map this member had no handler and the promise hung to timeout.
        const image = new Uint8Array([1, 2, 3]);
        const r = await roundTrip(link, w, "checkpoint", { type, id: 0, image });
        assert.equal(r, image);
        break;
      }
      case "recordingReset":
        link.deps.recordingReset = () => depCalls.push("recordingReset");
        deliver(w, { type });
        assert.ok(depCalls.includes("recordingReset"));
        break;
      case "recordingStarted": {
        const r = await roundTrip(link, w, "startRecording", { type, id: 0, ok: true });
        assert.equal((r as { ok: boolean }).ok, true);
        break;
      }
      case "recordingStopped": {
        const r = await roundTrip(link, w, "stopRecording", {
          type,
          id: 0,
          operations: [],
          events: [],
          printed: [],
          tainted: null,
          cycle: 0,
          state: null,
        });
        assert.ok(r);
        break;
      }
      case "exportFiles": {
        const r = await roundTrip(link, w, "exportFiles", { type, id: 0, files: null });
        assert.equal(r, null);
        break;
      }
      case "savExported": {
        const bytes = new Uint8Array([1, 2, 3]);
        const r = await roundTrip(link, w, "exportSav", { type, id: 0, bytes });
        assert.equal(r.bytes, bytes);
        break;
      }
      case "savImported": {
        const r = await roundTrip(
          link,
          w,
          "importSav",
          { type, id: 0, ok: true, room: 4 },
          { bytes: new Uint8Array([1, 2, 3]) },
        );
        assert.equal(r.ok, true);
        assert.equal(r.room, 4);
        break;
      }
      case "restored":
        deliver(w, { type, ok: true });
        assert.ok(depCalls.includes("restored"));
        break;
      case "booted":
        deliver(w, { type, profile: "2.917", kind: "binary" });
        assert.equal(state.phase, "running");
        assert.equal(state.profile, "2.917");
        assert.equal(state.profileKind, "binary");
        // The sound mode is the player's PC chip preference: Amiga (both
        // driver generations) and IIgs boots leave it, and the device
        // operand it implies, untouched.
        state.soundMode = "pc-speaker";
        for (const profile of ["amiga-2.316", "amiga-2.082", "iigs-1.014", "2.917"]) {
          deliver(w, { type, profile, kind: "binary" });
          assert.equal(state.soundMode, "pc-speaker", profile);
        }
        assert.ok(!audioCalls.some((call) => call.startsWith("setMode:")));
        break;
      case "projectPlayed": {
        const result = await roundTrip(link, w, "projectPlay", { type, id: 0, ok: true });
        assert.equal((result as { ok: boolean }).ok, true);
        break;
      }
      case "projectCreated": {
        const result = await roundTrip(link, w, "projectCreate", {
          type,
          id: 0,
          reason: "Open Create",
        });
        assert.equal((result as { reason: string }).reason, "Open Create");
        break;
      }
      case "roomTransition":
        deliver(w, {
          type,
          seq: 1,
          from: null,
          to: 3,
          cause: "boot",
          cycle: 0,
          patchGeneration: 0,
          scoreDelta: 0,
          gained: [],
          lost: [],
        });
        assert.equal(state.roomJournal.length, 1, "the journal collected the observation");
        assert.equal(state.roomJournal[0]!.to, 3);
        assert.equal(
          hook.room,
          3,
          "the room transition updates the player observation immediately",
        );
        break;
      case "flushed":
        deliver(w, {
          type,
          id: 1,
          taken: true,
          cycle: 2,
        });
        assert.ok(depCalls.includes("flushed"));
        break;
      case "metadataPatched":
        deliver(w, { type });
        break; // deliberate no-op — the assertion is that it is handled.
      case "patched": {
        const resources = [{ kind: "picture" as const, num: 3, hint: "7-0000abcd" }];
        const acked = link.awaitPatched(resources, 200);
        deliver(w, { type, resources, patchGen: 4 });
        assert.deepEqual(await acked, { resources, patchGen: 4 });
        break;
      }
      case "frame": {
        const visual = new Uint8Array(160 * 168);
        const priority = new Uint8Array(160 * 168);
        const text = new Uint8Array(40 * 25);
        deliver(w, {
          type,
          visual,
          priority,
          text,
          picRow: 1,
          statusBar: null,
          modal: null,
          pcModalClickToken: null,
          textMode: false,
          inputEnabled: true,
          inputReady: true,
          holdToMove: false,
          patchGeneration: 0,
          edit: "",
          cycle: 11,
        });
        // Transferred buffers are adopted, not copied.
        assert.equal(link.getLatestFrame()?.visual, visual);
        assert.equal(frames.length > 0, true);
        assert.equal(hook.frame > 0, true);
        break;
      }
      case "trace": {
        deliver(w, { type, epoch: 1, batch: 1, dropped: 2, records: [] });
        assert.equal(state.debugTraceDropped, 2);
        assert.ok(
          w.posted.some(
            (m) =>
              (m as { type: string }).type === "traceAck" && (m as { epoch: number }).epoch === 1,
          ),
          "each trace batch is acknowledged",
        );
        break;
      }
      case "print":
        deliver(w, { type, text: "hi" });
        assert.ok(logged.some((l) => l.startsWith("log:print")));
        break;
      case "status":
        deliver(w, { type, text: "Score: 1" });
        assert.equal(state.status, "Score: 1");
        break;
      case "shake":
        deliver(w, { type, shake: { dx: 8, dy: 4, palette: null } });
        assert.deepEqual(state.shake, { dx: 8, dy: 4, palette: null });
        deliver(w, { type, shake: null });
        assert.equal(state.shake, null);
        break;
      case "showObj":
        deliver(w, { type, viewNum: 7 });
        assert.equal(state.showObjView, 7);
        break;
      case "autosave":
        deliver(w, {
          type,
          image: "x",
          menus: [] as never,
          cycle: 1,
          room: 1,
        });
        assert.ok(depCalls.includes("autosave"));
        break;
      case "historyBatch": {
        deliver(w, {
          type,
          epoch: 3,
          batch: {
            segment: "e3.s1",
            batch: 2,
            seqStart: 0,
            seqEnd: 1,
            events: [],
            marks: [],
            sync: [],
          },
        });
        await testScheduler.yield();
        assert.ok(depCalls.includes("historyBatch"));
        assert.ok(
          w.posted.some(
            (m) =>
              (m as { type: string }).type === "historyAck" &&
              (m as { epoch: number }).epoch === 3 &&
              (m as { batch: number }).batch === 2,
          ),
          "a committed batch is acknowledged",
        );
        break;
      }
      case "historyView": {
        // Progress posts reach the controller but do not settle the query;
        // only the terminal report resolves it.
        const pending = link.query("historyViewSeek", { segment: 0, tick: 5 });
        const sent = w.posted.at(-1) as { id: number };
        let settled = false;
        void pending.then(() => (settled = true));
        deliver(w, {
          type,
          id: sent.id,
          final: false,
          generation: 3,
          segment: 0,
          tick: 2,
          seq: 1,
          cycle: 2,
          room: 1,
          score: 0,
          modal: null,
          canResume: true,
          diverged: null,
          error: null,
        });
        await testScheduler.yield();
        assert.equal(settled, false, "progress must not resolve the query");
        assert.ok(depCalls.includes("historyView"));
        deliver(w, {
          type,
          id: sent.id,
          final: true,
          generation: 3,
          segment: 0,
          tick: 5,
          seq: 2,
          cycle: 5,
          room: 1,
          score: 0,
          modal: null,
          canResume: true,
          diverged: null,
          error: null,
        });
        assert.equal((await pending).tick, 5);
        break;
      }
      case "historyRetained": {
        const r = await roundTrip(link, w, "historyRetain", {
          type,
          id: 0,
          boot: null,
          from: null,
        });
        assert.equal(r.boot, null);
        break;
      }
      case "historyTaken": {
        const r = await roundTrip(link, w, "historyViewTake", { type, id: 0, ok: true });
        assert.equal(r.ok, true);
        break;
      }
      case "previewUpdateResult": {
        const r = await roundTrip(link, w, "previewUpdate", {
          type,
          id: 0,
          runToken: "t",
          status: "committed",
          expected: null,
          current: null,
          patchGeneration: 2,
        });
        assert.equal((r as { status: string }).status, "committed");
        break;
      }
      case "previewUpdateStatus": {
        const r = await roundTrip(link, w, "previewUpdateStatus", {
          type,
          id: 0,
          runToken: "t",
          current: null,
          transaction: "unknown",
        });
        assert.equal((r as { transaction: string }).transaction, "unknown");
        break;
      }
      case "historyViewRestored": {
        const r = await roundTrip(link, w, "historyViewRestore", { type, id: 0, ok: true });
        assert.equal(r.ok, true);
        break;
      }
      case "historyRecovery": {
        const result = await roundTrip(link, w, "historyRecover", {
          type,
          id: 0,
          batches: [],
          boot: null,
          cycle: 0,
          room: 0,
        });
        assert.deepEqual(result.batches, []);
        break;
      }
      case "historyEnded": {
        await roundTrip(link, w, "historyEnd", { type, id: 0 });
        break;
      }
      case "controls":
        deliver(w, { type, controls: [] });
        assert.deepEqual(state.controls, []);
        break;
      case "inputEdit":
        deliver(w, { type, text: "look", revision: 0 });
        assert.deepEqual(state.gameEdit, { text: "look" });
        break;
      case "cycle":
        deliver(w, { type, cycle: 4, room: 2, egoX: 9, egoY: 10, delay: 1 });
        assert.equal(hook.cycle, 4);
        assert.equal(hook.room, 2);
        break;
      case "waitingForKey":
        deliver(w, { type, waiting: true });
        assert.equal(state.waitingForKey, true);
        break;
      case "repeatingLogic": {
        const named: (number | null)[] = [];
        link.deps.repeatingLogic = (logic) => named.push(logic);
        deliver(w, { type, logic: 1 });
        deliver(w, { type, logic: null });
        assert.deepEqual(named, [1, null]);
        break;
      }
      case "soundEnabled":
        deliver(w, { type, enabled: false });
        assert.equal(state.soundMuted, true);
        assert.ok(audioCalls.includes("setMuted"));
        break;
      case "sound":
        deliver(w, { type, soundNum: 3 });
        assert.equal(state.soundPlaying, true);
        break;
      case "soundOutput":
        deliver(w, { type, output: {} as never });
        assert.ok(audioCalls.includes("output"));
        break;
      case "soundTick":
        deliver(w, {
          type,
          stream: { namespace: "test", generation: 1 },
          tick: 0,
          outputs: [],
          complete: true,
        });
        assert.ok(audioCalls.includes("outputTick"));
        assert.equal(state.soundPlaying, false);
        break;
      case "soundPaused":
        deliver(w, { type, paused: true });
        assert.ok(audioCalls.includes("pauseOwner:worker:true"));
        break;
      case "stopSound":
        deliver(w, { type });
        assert.equal(state.soundPlaying, false);
        assert.ok(audioCalls.includes("finishSound"));
        break;
      case "quit":
        deliver(w, { type });
        assert.ok(depCalls.includes("gameQuit"));
        break;
      case "log":
        deliver(w, { type, text: "hello" });
        assert.ok(logged.includes("log:hello"));
        break;
      default:
        assert.fail(`unhandled member ${type satisfies never}`);
    }
  }
});

test("a stale-session replay observation cannot settle a current query", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { link } = makeLink();
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  const pending = link.query("replayAdvance", { ticks: 1 }, 200);
  const sent = w.posted.at(-1) as { id: number };
  let settled: unknown = "pending";
  void pending.then(
    (v) => (settled = v),
    (e) => (settled = e),
  );
  // Wrong walkthrough session: the onmessage guard drops it before dispatch.
  deliver(w, {
    type: "replay",
    sessionId: 99,
    id: sent.id,
    observation: fakeObservation({ sessionId: 99 }),
  });
  await testScheduler.yield();
  assert.equal(settled, "pending");
  // The current session's reply does settle it.
  deliver(w, {
    type: "replay",
    sessionId: 7,
    id: sent.id,
    observation: fakeObservation({ sessionId: 7 }),
  });
  await testScheduler.yield();
  assert.ok(typeof settled === "object" && settled !== null, "current-session reply settles");
});

test("a replaced worker's replies are dropped before dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { link, state } = makeLink();
  const w1 = fakeWorker();
  link.wireWorker(w1 as unknown as Worker);
  const pending = link.query("objects", {}, 500);
  void pending.catch(() => {});
  const w2 = fakeWorker();
  link.wireWorker(w2 as unknown as Worker);
  deliver(w1, { type: "objects", id: 1, objects: [] });
  await testScheduler.yield();
  // w1's message never reached its handler; the query stays pending.
  state.debugObjects = [];
  deliver(w2, { type: "objects", id: 1, objects: [{ num: 1 }] as never });
  assert.equal((await pending).length, 1);
});

test("wiring a fresh worker re-posts the armed debug channels", () => {
  const { link, state } = makeLink();
  state.debugChannels = { ownership: true, objects: true, trace: false, picture: true };
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  const first = w.posted[0] as { type: string; channels?: Record<string, boolean> };
  assert.equal(first.type, "debug", "the new worker re-arms before any boot traffic");
  assert.deepEqual(first.channels, { ownership: true, objects: true, trace: false, picture: true });
});

test("unregistered message shapes drop at ingress", () => {
  const { link } = makeLink();
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  deliver(w, null as never);
  deliver(w, { type: "notAMessage" } as never);
  deliver(w, 42 as never);
});

test("drainPendingQueries cancels outstanding requests", async () => {
  const { link } = makeLink();
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  const pending = link.query("objects");
  link.drainPendingQueries();
  await assert.rejects(pending, /aborted/);
});

test("a worker's boot acknowledgement stores only the bound physical resume pointer", (t) => {
  const store = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  });
  const booted: BootedGame = {
    installed: true,
    title: "KQ1",
    revision: testRevision("booted-rev"),
    files: {},
    words: [],
    folder: "games/kq1",
    hash: "e".repeat(64),
    alias: "kq1",
  };
  const { link, state } = makeLink({ getBootedGame: () => booted });
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  deliver(w, { type: "booted", profile: "2.917", kind: "binary" });
  assert.equal(state.phase, "running");
  assert.equal(
    store.get("monotio_agi.resumeTarget"),
    installedProgressLocator("games/kq1", booted.revision),
    "the pointer names the served folder's physical address",
  );
  assert.equal(
    store.get("monotio_agi.lastGame"),
    undefined,
    "the released key stays another release's value",
  );

  // A boot that bound no target — legacy read context, no folder — moves
  // nothing.
  store.clear();
  const unbound = makeLink({
    getBootedGame: () => ({ ...booted, folder: undefined }),
  });
  const w2 = fakeWorker();
  unbound.link.wireWorker(w2 as unknown as Worker);
  deliver(w2, { type: "booted", profile: "2.917", kind: "binary" });
  assert.equal(store.get("monotio_agi.resumeTarget"), undefined);
});

for (const completion of ["answer", "failure"] as const) {
  for (const retirement of ["cancel", "replace"] as const) {
    test(`a host ${completion} after ${retirement} is suppressed before posting or follow-up`, async () => {
      const { link, depCalls } = makeLink();
      const w = fakeWorker();
      link.wireWorker(w as unknown as Worker);
      let resolve!: (value: string) => void;
      let reject!: (reason: Error) => void;
      const delayed = new Promise<string>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      let answered = 0;
      link.deps.handleRoomAuthoring = () => delayed;
      link.deps.hostAnswered = () => {
        answered++;
      };
      deliver(w, { type: "hostRequest", generation: 1, id: 1, op: "room", context: { room: 3 } });
      if (retirement === "replace") link.wireWorker(fakeWorker() as unknown as Worker);
      else {
        deliver(w, { type: "interactionCancelled", generation: 1, id: 1, op: "room" });
        link.deps.handlePromptRequest = async () => "9";
        deliver(w, { type: "hostRequest", generation: 2, id: 1, op: "getnum", context: {} });
        deliver(w, { type: "interactionCancelled", generation: 1, id: 1, op: "room" });
      }
      if (completion === "answer") resolve("old room");
      else reject(new Error("old failure"));
      await delayed.catch(() => {});
      await testScheduler.yield();
      const posted = w.posted as { type: string; generation?: number; response?: string }[];
      assert.deepEqual(
        posted.filter((m) => m.type === "hostAnswer"),
        retirement === "replace"
          ? []
          : [{ type: "hostAnswer", generation: 2, id: 1, response: "9" }],
      );
      assert.equal(answered, retirement === "replace" ? 0 : 1);
      assert.equal(
        depCalls.filter((c) => c === "cancelPrompt").length,
        retirement === "cancel" ? 1 : 0,
      );
    });
  }
}

// Leaving an authoring request must stop its work, including any pending provider call.
for (const retirement of ["cancel", "replace", "terminate"] as const) {
  test(`an abandoned host request aborts its authoring work on ${retirement}`, () => {
    const { link } = makeLink();
    const w = fakeWorker();
    link.wireWorker(w as unknown as Worker);
    let signal: AbortSignal | undefined;
    link.deps.handleRoomAuthoring = (req) => {
      signal = (req as { readonly signal?: AbortSignal }).signal;
      return new Promise<string>(() => {});
    };
    deliver(w, { type: "hostRequest", generation: 1, id: 1, op: "room", context: { room: 3 } });
    assert.ok(signal, "authoring receives the request's cancellation signal");
    assert.equal(signal.aborted, false);
    if (retirement === "replace") link.wireWorker(fakeWorker() as unknown as Worker);
    else if (retirement === "terminate") link.terminateWorker();
    else deliver(w, { type: "interactionCancelled", generation: 1, id: 1, op: "room" });
    assert.equal(signal.aborted, true, "leaving the request stops its authoring work");
  });
}

test("a game that stops while it plays says its name and what stopped it", () => {
  for (const [title, message, says] of [
    [
      "My adventure",
      "Error: picture resource 77 not in container",
      "My adventure stopped: PICTURE 77 is missing.",
    ],
    ["", "Error: sound resource 5 not in container", "The game stopped: SOUND 5 is missing."],
    [
      "Harbor",
      "Error: LOGIC 3: random divides by a zero range.",
      "Harbor stopped: LOGIC 3: random divides by a zero range.",
    ],
  ] as const) {
    const booted = { installed: false, title } as BootedGame;
    const { link, state } = makeLink({ getBootedGame: () => booted });
    const w = fakeWorker();
    link.wireWorker(w as unknown as Worker);
    state.phase = "running";
    deliver(w, { type: "error", message });
    assert.equal(state.phase, "error");
    assert.equal(state.error, says);
  }
});

test("a game that never started keeps the reason as it came", () => {
  const { link, state } = makeLink();
  const w = fakeWorker();
  link.wireWorker(w as unknown as Worker);
  state.phase = "loading";
  deliver(w, { type: "error", message: "This game's screen could not load." });
  assert.equal(state.error, "This game's screen could not load.");
});
