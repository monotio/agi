import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createWorkerContext, type WorkerContext } from "../src/worker/context.ts";
import { createDebugController } from "../src/worker/debugController.ts";
import { installDebugController } from "../src/worker/debugLoader.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { createPlayHere } from "../src/worker/playHere.ts";
import { enterCreateRun } from "../src/worker/resumePoint.ts";
import type { WorkerControl, WorkerInbound } from "../src/worker/workerProtocol.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { createContainer } from "../../src/container/container.ts";
import { stored } from "./updated-game.ts";
import { collectSegments, replayHistorySegment } from "./worker-ctx.ts";

const WORDS: [string, number][] = [
  ["look", 10],
  ["leave", 11],
  ["count", 12],
  ["wait", 13],
];
/** It rolls the first random number of the game, which the timeline records, before it fails. */
const MISTAKE = "random(1,200,v84);assignn(v201,77);load.pic(v201);";
/** Each word stops the game in another way; v80 counts the cycles. */
const ROOM = `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();accept.input();}
increment(v80);
if(said("look")){set(f210);}
if(isset(f210)){increment(v81);if(equaln(v81,5)){${MISTAKE}}}
if(said("leave")){new.room(9);}
if(said("wait")){again: if(!have.key()){goto(again);}${MISTAKE}}
if(said("count")){get.num("How many?",v202);${MISTAKE}}
return;`;

/** What a player could tell two moments apart by; it also reads a game that waits for an answer. */
function game(ctx: WorkerContext) {
  const engine = ctx.run.engine!;
  const { text, visual } = engine.getPresentation();
  return {
    vars: [...engine.vars],
    flags: [...engine.flags],
    random: structuredClone(ctx.run.rng),
    question: engine.hostInteraction?.kind,
    text: decodeTextRows(text),
    screen: visual.slice(),
    state: engine.readState(),
  };
}

/** The game as the page runs it, by its own timers, a while into room 1. */
function start(t: TestContext, mode: "Play" | "Create") {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const container = createContainer();
  const logics = [
    "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
    ROOM,
    `if(isset(f5)){${MISTAKE}}return;`,
  ];
  for (const [num, source] of logics.entries())
    container.putResource(
      "logic",
      num,
      assembleLogic(source, { dictionary: new Map(WORDS) }).payload,
    );
  container.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf6, 10, 10, 60, 10, 0xff));
  const control: WorkerControl[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => {
      control.push(message);
      if (message.type === "historyBatch")
        send({ type: "historyAck", epoch: message.epoch, batch: message.batch.batch });
    },
    presentation: () => {},
    now: () => now,
    seedWord: () => 4711,
  });
  installDebugController(ctx, createDebugController(ctx));
  Object.assign(ctx.fns, createPlayHere(ctx));
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());
  const errors = () => control.filter((message) => message.type === "error").length;
  /** The game after the last thing that went well. */
  let good: ReturnType<typeof game> & { tick: number };
  const note = () => {
    const tick = ctx.run.cycle.tickCount - ctx.history.tickBase;
    if (!errors()) good = { ...game(ctx), tick };
  };
  const send = (message: WorkerInbound) => {
    onWorkerMessage(ctx, message);
    if (message.type !== "historyAck") note();
  };
  const run = (ms: number) => {
    for (const end = now + ms; now < end;) {
      now += 10;
      t.mock.timers.tick(10);
      note();
    }
  };
  function last<T extends WorkerControl["type"]>(type: T) {
    const message = control.findLast((sent) => sent.type === type);
    assert.ok(message, `the page got ${type}`);
    return message as Extract<WorkerControl, { type: T }>;
  }
  send({
    type: "boot",
    files: Object.fromEntries(container.files),
    words: WORDS,
    profile: "2.936",
  });
  run(1_000);
  if (mode === "Create") enterCreateRun(ctx);
  // Between two full seconds, so the game's own clock does not turn as it stops.
  run(700);
  return {
    ctx,
    send,
    run,
    last,
    errors,
    good: () => good,
    /** The timeline as the page stores it when it opens it: the game is paused first. */
    timeline() {
      send({ type: "pause", paused: true });
      return stored(collectSegments(control));
    },
  };
}
type Game = ReturnType<typeof start>;

/** The game asks "How many?", and the answer sets off the mistake. */
function answer(h: Game, response: string, before = () => {}): void {
  h.send({ type: "input", text: "count" });
  h.run(500);
  const { generation, id } = h.last("hostRequest");
  before();
  h.send({ type: "hostAnswer", generation, id, response });
}

const STOPS: [string, (h: Game) => void][] = [
  ["a mistake some cycles later", (h) => h.send({ type: "input", text: "look" })],
  ["a room without LOGIC", (h) => h.send({ type: "input", text: "leave" })],
  ["the answer to its question", (h) => answer(h, "4")],
  // The timeline goes to storage in batches: one closes at 256 events, or at 256 KB.
  [
    "an answer that fills a batch",
    (h) =>
      answer(h, "4", () => {
        const { history } = h.ctx;
        while (history.open.events.length < 255) h.send({ type: "soundEnabled", enabled: true });
      }),
  ],
  ["an answer as large as a batch", (h) => answer(h, "4".padEnd(300_000))],
  [
    "the key it waits for",
    (h) => {
      h.send({ type: "input", text: "wait" });
      h.run(500);
      assert.ok(h.ctx.run.engine!.awaitingKey);
      h.send({ type: "key", code: 13 });
    },
  ],
];

for (const mode of ["Play", "Create"] as const)
  for (const [name, stop] of STOPS)
    test(`in ${mode} the timeline of a game stopped by ${name} plays to the last good moment`, (t) => {
      const h = start(t, mode);
      stop(h);
      h.run(500);
      assert.equal(h.errors(), 1);
      // Nothing the page still sends to the stopped game belongs to its timeline.
      h.send({ type: "input", text: "look" });
      const { segments } = h.timeline();
      assert.equal(segments.length, 1);
      const [segment] = segments;
      for (const anchor of [undefined, segment!.anchors.length - 1]) {
        const drive = replayHistorySegment(segment!, anchor === undefined ? {} : { anchor });
        assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
        assert.deepEqual({ ...game(drive.ctx), tick: drive.tick }, h.good());
      }
    });

/** Look at a moment of the timeline and resume there. */
function resumeFrom(h: Game, recording: ReturnType<Game["timeline"]>, tick: number) {
  h.send({ type: "historyViewStart", id: 10, recording, segment: 0, tick });
  const view = h.last("historyView");
  assert.ok(view.canResume, String(view.error));
  h.send({ type: "historyRetain", id: 11 });
  const { generation, seq } = view;
  h.send({ type: "historyViewTake", id: 12, generation, segment: 0, tick: view.tick, seq });
  assert.ok(h.last("historyTaken").ok, h.last("historyTaken").message);
  return h.last("historyRetained");
}

for (const [mode, name, stop] of [
  ["Play", ...STOPS[1]!],
  ["Create", ...STOPS[0]!],
  ["Create", ...STOPS[1]!],
] as const)
  test(`in ${mode} a game stopped by ${name} comes back at its last good moment, also by Undo rewind`, (t) => {
    const h = start(t, mode);
    stop(h);
    h.run(500);
    const { tick: end, ...good } = h.good();
    const recording = h.timeline();
    const kept = resumeFrom(h, recording, end - 10);
    assert.ok(h.ctx.run.engine!.vars[80]! < good.vars[80]!, "the earlier moment");
    assert.ok(kept.boot, kept.reason);
    assert.deepEqual([kept.from?.segment, kept.from?.tick], [recording.segments[0]!.id, end]);
    h.send({ type: "historyViewRestore", id: 13, boot: kept.boot, from: kept.from });
    assert.ok(h.last("historyViewRestored").ok);
    assert.deepEqual(game(h.ctx), good);
    resumeFrom(h, recording, end);
    assert.deepEqual(game(h.ctx), good);
  });

for (const mode of ["Play", "Create"] as const)
  test(`in ${mode} Undo rewind keeps the last good moment of a stopped game whose timeline is closed`, (t) => {
    const h = start(t, mode);
    STOPS[1]![1](h);
    h.run(500);
    const { tick, ...good } = h.good();
    const [segment] = h.timeline().segments;
    h.send({ type: "historyRetain", id: 11 });
    const { boot, from, reason } = h.last("historyRetained");
    assert.deepEqual([boot, from?.segment, reason], [null, segment!.id, "stopped"]);
    h.send({ type: "historyRetain", id: 12, segment: segment! });
    const kept = h.last("historyRetained");
    assert.ok(kept.boot, kept.reason);
    assert.equal(kept.from?.tick, tick);
    h.send({ type: "historyViewRestore", id: 13, boot: kept.boot, from: kept.from });
    assert.deepEqual(game(h.ctx), good);
  });

for (const debug of [false, true])
  test(`a stopped game goes on in a timeline of its own, once it plays again${debug ? ", also after the debugger" : ""}`, (t) => {
    const h = start(t, "Create");
    // On a busy computer the polls carry the clock of the sound themselves.
    clearInterval(h.ctx.run.cycle.soundTimer!);
    if (debug) h.send({ type: "debugAttach", id: 1, sources: {} });
    STOPS[0]![1](h);
    h.run(500);
    if (debug) h.send({ type: "debugDetach", id: 2, epoch: h.ctx.run.debugger.epoch });
    h.send({ type: "playHere", id: 3, room: 2, x: 0, y: 0, launch: { state: {} } });
    assert.equal(h.errors(), 2, "room 2 stops at its door");
    const [stopped, ...more] = h.timeline().segments;
    assert.equal(more.length, 0, "a game that stands still records nothing");
    h.send({ type: "pause", paused: false });
    h.send({ type: "playHere", id: 4, room: 1, x: 0, y: 0, launch: { state: {} } });
    h.run(1_000);
    const { segments } = h.timeline();
    assert.equal(segments.length, 2);
    assert.equal(segments[1]!.boot.resumedFrom!.tick, stopped!.end!.tick);
    for (const segment of segments) {
      const drive = replayHistorySegment(segment);
      assert.deepEqual([drive.error, drive.diverged], [null, null]);
      if (segment === segments[1])
        assert.deepEqual(
          drive.ctx.run.engine!.captureReplayState(),
          h.ctx.run.engine!.captureReplayState(),
        );
    }
  });
