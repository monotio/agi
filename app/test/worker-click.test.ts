import { loadAppearance } from "../src/render/appearance.ts";
// These synchronous state-machine tests begin after platform assets are ready.
await Promise.all(
  ["amiga-2.082", "amiga-2.202", "amiga-2.310", "iigs-1.014"].map((id) => loadAppearance(id)),
);

/**
 * Pointer clicks: admitted only while the interpreter could consume them —
 * an open modal, a parked key wait or a suspended host answer owns the
 * screen — recorded as history causes, then drained by the engine's input
 * phase (test/click-move.test.ts owns the movement semantics).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { OperationRecorder } from "../../src/agent/recordedReplay.ts";
import type { ProfileId } from "../../src/runtime/profile.ts";
import type { HistoryBatch, HistoryBoot, HistorySegment } from "../../src/agent/history.ts";
import { gameContainer, replayHistorySegment } from "./worker-ctx.ts";
import { createWorkerContext, type WorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type {
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
} from "../src/worker/workerProtocol.ts";

/** 1 loop, 1 cel: a solid width x height block of color 5. */
function solidView(width: number, height: number): Uint8Array {
  const rows = Array.from({ length: height }, () => [0x50 | width, 0]).flat();
  return new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, width, height, 0, ...rows]);
}

/** The click-move test's ego setup: a 4-wide block at (20, 100), step 1. */
const EGO_SETUP = `
  if (!isset(f200)) {
    set(f200);
    configure.screen(1, 22, 0);
    load.pic(v250); overlay.pic(v250); show.pic();
    animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
    assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
    accept.input();
  }
  return;
`;

function clickSession(profile: ProfileId, logic = EGO_SETUP) {
  const container = gameContainer([logic], (c) => {
    c.putResource("picture", 0, Uint8Array.of(0xff));
    c.putResource("view", 0, solidView(4, 10));
  });
  const control: WorkerControl[] = [];
  const frames: Extract<WorkerPresentation, { type: "frame" }>[] = [];
  let now = 0;
  const ctx: WorkerContext = createWorkerContext({
    control: (message) => control.push(message),
    presentation: (message) => {
      if (message.type === "frame") frames.push(message);
    },
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
  const send = (msg: WorkerInbound): void => onWorkerMessage(ctx, msg);
  send({ type: "boot", profile, files: Object.fromEntries(container.files), words: [] });
  ctx.fns.stopTimers();
  const tick = (n = 1): void => {
    for (let i = 0; i < n; i++) {
      now += 1000 / 60;
      ctx.fns.hostTick();
    }
  };
  // The IIgs admits a pass after v10 + 1 timer increments (docs/fidelity.md
  // "Input and pacing"): with v10 = 0 that is one 50 ms increment, three frames.
  const framesPerPass = profile === "iigs-1.014" ? 3 : 1;
  const passes = (n = 1): void => tick(n * framesPerPass);
  const clickCauses = () =>
    ctx.history.open.events.filter((e) => e.cause.kind === "click").map((e) => e.cause);
  return { ctx, control, frames, send, tick, passes, clickCauses };
}

test("a click message records the cause and the engine walks ego to it", () => {
  const { ctx, send, tick, clickCauses } = clickSession("amiga-2.316");
  tick(2);
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.equal(ego.x, 20);

  ctx.run.recording.recording = {
    tape: new OperationRecorder(),
    events: [],
    printed: [],
    tainted: null,
  };
  send({ type: "click", x: 161, y: 108 });
  assert.deepEqual(clickCauses(), [{ kind: "click", x: 161, y: 108 }]);
  assert.deepEqual(ctx.run.input.clickQueue, [[161, 108]], "queued for the next input phase");

  tick(1);
  assert.equal(ego.motionMode, 4, "the click starts click-move");
  assert.deepEqual(ctx.run.input.clickQueue, [], "the input phase drained it");
  // The batch records only when non-empty; the click-free ticks carry none.
  const clickCalls = ctx.run.recording.recording!.tape.operations.flatMap((op) =>
    op[0] === "tick" || op[0] === "release" ? op[1].filter((c) => c[0] === "clicks") : [],
  );
  assert.deepEqual(clickCalls, [["clicks", [[161, 108]]]]);
  // Clicks are stream-only history — never a stored game-test UI event.
  assert.equal(ctx.run.recording.recording!.events.length, 0);

  tick(80);
  assert.equal(ego.x, 78);
  assert.equal(ego.y, 100);
  assert.equal(ego.motionMode, 0, "arrival ends click-move");
});

test("a click under an open modal is dropped, not queued or recorded", () => {
  const { ctx, send, tick, clickCauses } = clickSession(
    "amiga-2.316",
    `if (!isset(f201)) { set(f201); print("Hello"); } return;`,
  );
  tick(1);
  assert.notEqual(ctx.run.engine!.modalKind, null, "the print window is open");
  send({ type: "click", x: 161, y: 108 });
  assert.deepEqual(ctx.run.input.clickQueue, []);
  assert.deepEqual(clickCauses(), []);
});

// README "Click to walk": the app sends a PC click only while that setting is
// on, so the worker admits it like an Amiga click and the engine walks it.
test("a click on a PC profile records the cause and the engine walks ego there", () => {
  const { ctx, send, tick, clickCauses } = clickSession("2.936");
  tick(2);
  send({ type: "click", x: 161, y: 108 });
  assert.deepEqual(ctx.run.input.clickQueue, [[161, 108]]);
  assert.deepEqual(clickCauses(), [{ kind: "click", x: 161, y: 108 }]);
  tick(80);
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.deepEqual([ego.x, ego.y], [78, 100]);
  assert.equal(ego.motionMode, 0, "arrival ends the walk");
});

test("a PC click under an open message window is dropped, not queued or recorded", () => {
  const { ctx, send, tick, clickCauses } = clickSession(
    "2.936",
    `if (!isset(f201)) { set(f201); print("Hello"); } return;`,
  );
  tick(1);
  assert.notEqual(ctx.run.engine!.modalKind, null, "the print window is open");
  send({ type: "click", x: 161, y: 108 });
  assert.deepEqual(ctx.run.input.clickQueue, []);
  assert.deepEqual(clickCauses(), []);
});

test("a PC canvas activation acknowledges only the modal the player pressed on", () => {
  const { ctx, send, tick, frames, clickCauses } = clickSession(
    "2.936",
    `if (!isset(f200)) {
       set(f200);
       print("Hello");
       print("Hello");
       show.obj(0);
       show.pri.screen();
     }
     return;`,
  );
  const engine = ctx.run.engine!;
  const tape = new OperationRecorder();
  ctx.run.recording.recording = { tape, events: [], printed: [], tainted: null };
  const tokens = new Set<string>();
  const dismissals = () => ctx.history.open.events.filter((e) => e.cause.kind === "dismiss");
  for (const kind of ["print", "print", "showObj", "showPri"]) {
    tick(1);
    assert.equal(engine.modalKind, kind);
    const token = frames.at(-1)?.pcModalClickToken;
    assert.ok(token, `the ${kind} frame offers a click acknowledgment`);
    assert.equal(tokens.has(token), false, "each window has its own token");

    for (const staleToken of tokens) send({ type: "pcModalClick", token: staleToken });
    assert.equal(engine.modalKind, kind, "an older activation leaves the current window open");
    tokens.add(token);
    send({ type: "pcModalClick", token });
    send({ type: "pcModalClick", token });
    assert.equal(engine.modalKind, null);
    assert.equal(dismissals().length, tokens.size);
  }
  assert.equal(tape.operations.filter(([op]) => op === "ack").length, 4);
  assert.deepEqual(clickCauses(), []);
  assert.deepEqual(ctx.run.input.clickQueue, []);
});

test("a PC click closes the Inventory", () => {
  // f13 makes it a list to choose from. A click leaves it as Esc does, with nothing chosen.
  for (const [setup, chosen] of [
    ["", 7],
    ["set(f13);", 0xff],
  ] as const) {
    const { ctx, send, tick, frames } = clickSession(
      "2.936",
      `if (!isset(f200)) { set(f200); assignn(v25, 7); ${setup} status(); } return;`,
    );
    tick(1);
    const engine = ctx.run.engine!;
    assert.equal(engine.modalKind, "inventory");
    const token = frames.at(-1)?.pcModalClickToken;
    assert.ok(token, "the Inventory takes a click");
    send({ type: "pcModalClick", token });
    assert.equal(engine.modalKind, null);
    assert.equal(engine.vars[25], chosen);
    const causes = ctx.history.open.events.map((event) => event.cause.kind);
    assert.deepEqual(causes, ["dismiss"], "recorded like any window the player closes");
  }
});

test("PC canvas activation keeps confirmations, calibration and native windows open", () => {
  for (const [profile, action, kind] of [
    ["2.936", "restart.game();", "print"],
    ["2.936", "quit(0);", "print"],
    ["2.936", "init.joy();", "print"],
    ["amiga-2.316", 'print("Hello");', "print"],
    ["iigs-1.014", 'print("Hello");', "print"],
  ] as const) {
    const { ctx, send, passes, frames } = clickSession(
      profile,
      `if (!isset(f200)) { set(f200); ${action} } return;`,
    );
    if (action === "init.joy();")
      send({ type: "joystick", sample: { x: 0, y: 0, button1: false, button2: false } });
    passes(1);
    const engine = ctx.run.engine!;
    assert.equal(engine.modalKind, kind, action);
    assert.equal(frames.at(-1)?.pcModalClickToken, null, action);
    send({ type: "pcModalClick", token: `${ctx.run.generation}:${engine.modalSerial}` });
    assert.equal(engine.modalKind, kind, action);
    assert.equal(
      ctx.history.open.events.some((e) => e.cause.kind === "dismiss"),
      false,
      action,
    );
  }
});

test("a pending PC modal activation cannot acknowledge during pause or after a replacement boot", () => {
  const { ctx, send, tick, frames } = clickSession(
    "2.936",
    `if (!isset(f200)) { set(f200); print("Hello"); } return;`,
  );
  tick(1);
  const token = frames.at(-1)?.pcModalClickToken;
  assert.ok(token);
  send({ type: "pause", paused: true });
  send({ type: "pcModalClick", token });
  assert.equal(ctx.run.engine!.modalKind, "print");
  send({ type: "pause", paused: false });

  const files = Object.fromEntries(ctx.run.engine!.containerFiles);
  const priorSerial = ctx.run.engine!.modalSerial;
  send({ type: "boot", profile: "2.936", files, words: [] });
  ctx.fns.stopTimers();
  tick(1);
  assert.equal(ctx.run.engine!.modalSerial, priorSerial, "the fresh engine reuses the serial");
  assert.notEqual(frames.at(-1)?.pcModalClickToken, token);
  send({ type: "pcModalClick", token });
  assert.equal(ctx.run.engine!.modalKind, "print");
});

test("a PC click on the status bar or prompt rows is dropped, not queued or recorded", () => {
  const { ctx, send, tick, clickCauses } = clickSession("2.936");
  tick(2);
  for (const y of [0, 2, 7, 176, 180, 199]) {
    send({ type: "click", x: 161, y });
    assert.deepEqual(ctx.run.input.clickQueue, [], `y=${y} not queued`);
    assert.deepEqual(clickCauses(), [], `y=${y} not recorded in history`);
  }
  tick(5);
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.deepEqual([ego.x, ego.y], [20, 100]);
});

test("a PC click blocked by prevent.input, program.control, a persistent f15 window or an inactive ego is dropped", () => {
  for (const [label, extra] of [
    ["prevent.input", "prevent.input();"],
    ["program.control", "program.control();"],
    ["persistent f15 window", 'set(f15); print.at("Banner", 2, 2, 20);'],
    ["erased ego", "erase(o0);"],
    ["stopped ego", "stop.update(o0);"],
  ] as const) {
    const { ctx, send, tick, clickCauses } = clickSession(
      "2.936",
      `if (!isset(f200)) {
         set(f200);
         configure.screen(1, 22, 0);
         load.pic(v250); overlay.pic(v250); show.pic();
         animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
         assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
         accept.input();
         ${extra}
       }
       return;`,
    );
    tick(2);
    send({ type: "click", x: 161, y: 108 });
    assert.deepEqual(ctx.run.input.clickQueue, [], `${label}: not queued`);
    assert.deepEqual(clickCauses(), [], `${label}: not recorded`);
    tick(5);
    assert.equal(ctx.run.engine!.screenObjects[0]!.x, 20, `${label}: ego stays at 20`);
  }
});

test("a stale PC click arriving after prevent.input is dropped and frames publish pcClickWalkReady", () => {
  const { ctx, frames, send, tick, clickCauses } = clickSession(
    "2.936",
    `if (!isset(f200)) {
       set(f200);
       configure.screen(1, 22, 0);
       load.pic(v250); overlay.pic(v250); show.pic();
       animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
       assignn(v251, 1); step.size(o0, v251); step.time(o0, v251);
       accept.input();
     }
     if (isset(f210)) { reset(f210); draw(o0); }
     if (isset(f211)) { reset(f211); prevent.input(); }
     return;`,
  );
  tick(2);
  assert.equal(
    frames.at(-1)?.pcClickWalkReady,
    false,
    "undrawn ego on accept.input title screen reports pcClickWalkReady: false",
  );

  ctx.run.engine!.flags[210] = 1;
  tick(1);
  assert.equal(
    frames.at(-1)?.pcClickWalkReady,
    true,
    "drawn ego under accept.input + player.control reports pcClickWalkReady: true",
  );

  // Script calls prevent.input() while ego remains drawn and under player.control().
  ctx.run.engine!.flags[211] = 1;
  tick(1);
  assert.equal(frames.at(-1)?.pcClickWalkReady, false, "prevent.input withdraws pcClickWalkReady");

  // Stale click from the preceding UI frame arrives now and must be dropped.
  send({ type: "click", x: 161, y: 108 });
  assert.deepEqual(ctx.run.input.clickQueue, []);
  assert.deepEqual(clickCauses(), []);
  tick(10);
  assert.equal(ctx.run.engine!.screenObjects[0]!.x, 20);
});

test("a valid PC play-area click records and replays identically through the history drive", () => {
  const { ctx, control, send, tick } = clickSession("2.936");
  tick(2);
  // Outside clicks beforehand leave no trace in history or replay.
  send({ type: "click", x: 161, y: 2 });
  send({ type: "click", x: 161, y: 180 });
  send({ type: "click", x: 161, y: 108 });
  tick(80);
  const ego = ctx.run.engine!.screenObjects[0]!;
  assert.deepEqual([ego.x, ego.y], [78, 100]);
  assert.equal(ego.motionMode, 0);
  send({ type: "pause", paused: true });

  let boot: HistoryBoot | undefined;
  const segment: HistorySegment = {
    id: "pc-click",
    boot: undefined as unknown as HistoryBoot,
    anchors: [],
    events: [],
    marks: [],
    sync: [],
  };
  for (const message of control) {
    if (message.type !== "historyBatch") continue;
    const batch: HistoryBatch = message.batch;
    if (batch.boot !== undefined) boot = batch.boot;
    segment.events.push(...batch.events);
    segment.marks.push(...batch.marks);
    segment.sync.push(...batch.sync);
    if (batch.clock !== undefined) (segment.clock ??= []).push(...batch.clock);
    if (batch.anchor !== undefined) segment.anchors.push(batch.anchor);
    if (batch.end !== undefined) segment.end = batch.end;
  }
  assert.ok(boot);
  segment.boot = boot;
  assert.deepEqual(
    segment.events.filter((e) => e.cause.kind === "click").map((e) => e.cause),
    [{ kind: "click", x: 161, y: 108 }],
  );

  const outcome = replayHistorySegment(segment);
  assert.equal(outcome.error, null);
  assert.equal(outcome.diverged, null);
  const replayedEgo = outcome.ctx.run.engine!.screenObjects[0]!;
  assert.deepEqual([replayedEgo.x, replayedEgo.y], [78, 100]);
  assert.equal(replayedEgo.motionMode, 0);
});

test("a queued click rides the retained boot and lands on the restored session", () => {
  const { ctx, control, send, tick } = clickSession("amiga-2.316");
  tick(2);
  send({ type: "click", x: 161, y: 108 });
  send({ type: "pause", paused: true });
  send({ type: "historyRetain", id: 1 });
  const retained = control.find(
    (m): m is Extract<WorkerControl, { type: "historyRetained" }> =>
      m.type === "historyRetained" && m.id === 1,
  );
  assert.ok(retained?.boot, "the parked session is resumable");
  assert.deepEqual(
    retained.boot.clickQueue,
    [[161, 108]],
    "the snapshot carries the undrained click",
  );

  send({ type: "historyViewRestore", id: 2, boot: retained.boot, from: retained.from });
  const restored = control.find(
    (m): m is Extract<WorkerControl, { type: "historyViewRestored" }> =>
      m.type === "historyViewRestored" && m.id === 2,
  );
  assert.ok(restored?.ok, JSON.stringify(restored));
  assert.deepEqual(ctx.run.input.clickQueue, [[161, 108]], "the adopted session keeps it");

  send({ type: "pause", paused: false });
  tick(1);
  assert.equal(ctx.run.engine!.screenObjects[0]!.motionMode, 4, "the restored click walks ego");
});

test("a recorded click replays through the history drive", () => {
  const { ctx, control, send, tick } = clickSession("amiga-2.316");
  tick(2);
  send({ type: "click", x: 161, y: 108 });
  tick(80);
  assert.equal(ctx.run.engine!.screenObjects[0]!.x, 78, "the live walk completed");
  send({ type: "pause", paused: true });

  let boot: HistoryBoot | undefined;
  const segment: HistorySegment = {
    id: "s",
    boot: undefined as unknown as HistoryBoot,
    anchors: [],
    events: [],
    marks: [],
    sync: [],
  };
  for (const message of control) {
    if (message.type !== "historyBatch") continue;
    const batch: HistoryBatch = message.batch;
    if (batch.boot !== undefined) boot = batch.boot;
    segment.events.push(...batch.events);
    segment.marks.push(...batch.marks);
    segment.sync.push(...batch.sync);
    if (batch.clock !== undefined) (segment.clock ??= []).push(...batch.clock);
    if (batch.anchor !== undefined) segment.anchors.push(batch.anchor);
    if (batch.end !== undefined) segment.end = batch.end;
  }
  assert.ok(boot);
  segment.boot = boot;

  const outcome = replayHistorySegment(segment);
  assert.equal(outcome.error, null);
  assert.equal(outcome.diverged, null, "every sync mark held");
  assert.equal(outcome.ctx.run.engine!.screenObjects[0]!.x, 78, "the replayed click walked ego");
});

test("clicking inside an open print window dismisses it on Amiga and IIgs while outside clicks drop", () => {
  for (const profile of ["amiga-2.316", "iigs-1.014"] as const) {
    const { ctx, send, passes, clickCauses } = clickSession(
      profile,
      `if (!isset(f201)) { set(f201); print("Hello"); } return;`,
    );
    passes(1);
    assert.equal(ctx.run.engine!.modalKind, "print");
    // Outside the window (y = 80..103): dropped.
    send({ type: "click", x: 161, y: 108 });
    assert.deepEqual(ctx.run.input.clickQueue, []);
    assert.deepEqual(clickCauses(), []);
    // Inside the window at (160, 88): queued and dismisses on the next tick.
    send({ type: "click", x: 160, y: 88 });
    assert.deepEqual(clickCauses(), [{ kind: "click", x: 160, y: 88 }]);
    passes(1);
    assert.equal(ctx.run.engine!.modalKind, null);
  }
});

test("amiga-2.082 left-click answers a text.screen have.key wait; no build turns a priority-screen click into Enter", () => {
  const textLogic = `
    if (!isset(f201)) {
      set(f201);
      text.screen();
      wait: if (!have.key()) { goto wait; }
      assignv(v100, v19);
      graphics();
    }
    return;
  `;
  const early = clickSession("amiga-2.082", textLogic);
  early.tick(1);
  assert.equal(early.ctx.run.engine!.awaitingKey, true);
  early.send({ type: "click", x: 160, y: 100 });
  assert.equal(early.ctx.run.engine!.awaitingKey, false);
  assert.equal(early.ctx.run.engine!.vars[100], 0x0d);

  const later = clickSession("amiga-2.316", textLogic);
  later.tick(1);
  assert.equal(later.ctx.run.engine!.awaitingKey, true);
  later.send({ type: "click", x: 160, y: 100 });
  assert.equal(later.ctx.run.engine!.awaitingKey, true);

  const priLogic = `if (!isset(f202)) { set(f202); show.pri.screen(); } return;`;
  const earlyPri = clickSession("amiga-2.082", priLogic);
  earlyPri.tick(1);
  assert.equal(earlyPri.ctx.run.engine!.modalKind, "showPri");
  earlyPri.send({ type: "click", x: 160, y: 100 });
  earlyPri.tick(1);
  // F-IN-11: show.pri.screen never raises 2.082's text-mode flag.
  assert.equal(earlyPri.ctx.run.engine!.modalKind, "showPri");

  const laterPri = clickSession("amiga-2.316", priLogic);
  laterPri.tick(1);
  assert.equal(laterPri.ctx.run.engine!.modalKind, "showPri");
  laterPri.send({ type: "click", x: 160, y: 100 });
  laterPri.tick(1);
  assert.equal(laterPri.ctx.run.engine!.modalKind, "showPri");
});

test("iigs-1.014 f15 window lets an outside click walk and accepts a click inside", () => {
  const { ctx, send, passes } = clickSession(
    "iigs-1.014",
    `if (!isset(f200)) {
       set(f200);
       configure.screen(1, 22, 0);
       load.pic(v250); overlay.pic(v250); show.pic();
       animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
       assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
       set(f15);
       print.at("Banner", 2, 2, 20);
     }
     if (have.key()) { assignv(v100, v19); }
     return;`,
  );
  passes(2);
  assert.equal(ctx.run.engine!.modalKind, null, "f15 left the window non-blocking");
  // The f15 branch sets $1590, which passes the walk gate at seg3+0xa4b.
  send({ type: "click", x: 161, y: 108 });
  passes(1);
  assert.equal(ctx.run.engine!.screenObjects[0]!.motionMode, 4, "click-move mode");
  // Clicking inside the banner at (30, 24) enqueues Enter (0x0d) for have.key().
  send({ type: "click", x: 30, y: 24 });
  passes(1);
  assert.equal(ctx.run.engine!.vars[100], 0x0d);
});

test("native sound switches leave a parked have.key wait parked on Amiga and IIgs", () => {
  for (const profile of ["amiga-2.202", "iigs-1.014"] as const) {
    const { ctx, send, passes } = clickSession(
      profile,
      "wait: if (!have.key()) {goto wait;} assignv(v100,v19); return;",
    );
    passes(1);
    assert.equal(ctx.run.engine!.awaitingKey, true);
    assert.equal(ctx.run.engine!.flags[9], 1);
    ctx.run.recording.recording = {
      tape: new OperationRecorder(),
      events: [],
      printed: [],
      tainted: null,
    };
    send({ type: "key", code: 0xff00 });
    assert.equal(ctx.run.engine!.flags[9], 0);
    assert.equal(ctx.run.engine!.awaitingKey, true, "the native switch posts no character event");
    send({ type: "key", code: 0x61 });
    assert.equal(ctx.run.engine!.vars[100], 0x61);
  }
});
