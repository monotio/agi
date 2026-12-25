/** Player rule: Undo rewind goes back through Updates, and an Update that restarts the room shows the room's new parts. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { createDebugController } from "../src/worker/debugController.ts";
import { installDebugController } from "../src/worker/debugLoader.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { projectAdmissionIdentity } from "../src/worker/projectAdmission.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { validateHistoryRecording, type HistoryRecording } from "../../src/agent/history.ts";
import { testProjectId, testRevision } from "./identity.ts";
import { collectSegments, replayHistorySegment } from "./worker-ctx.ts";
import type { RoomLaunchRequest } from "../src/worker/roomLaunch.ts";
import type { WorkerContext } from "../src/worker/context.ts";
import type { WorkerControl, WorkerInbound } from "../src/worker/workerProtocol.ts";

const GLOBAL = `if (v0 == 0) { new.room(1); }
call.v(v0);
if (said("look")) { print("Old words"); }
if (isset(f90)) { reset(f90); stuck: goto stuck; }
return;`;
// A room draws its picture, plays a sound that sets f60 when it ends, and rolls v84 once on entry
// and v85 every cycle.
const ROOM = (visit: number) => `if (isset(f5)) {
  increment(v83);
  assignn(v81, ${visit});
  random(1, 200, v84);
  load.pic(v0);
  draw.pic(v0);
  show.pic();
  load.sound(1);
  sound(1, f60);
  accept.input();
}
random(1, 200, v85);
return;`;
const DOCUMENTS: Readonly<Record<string, string>> = {
  "logic:0": GLOBAL,
  "logic:1": ROOM(1),
  "logic:2": ROOM(1),
  "picture:1": "vis 1\nfill 1,1\nend\n",
  "picture:2": "vis 2\nfill 1,1\nend\n",
  "sound:1": JSON.stringify([{ notes: [{ duration: 900, freqDivisor: 226, attenuation: 0 }] }]),
  words: '[["look",10]]',
  inventory: '[{"name":"key","startingRoom":1},{"name":"coin","startingRoom":2}]',
  world: "{}",
};
const NEW_PICTURE = { ...DOCUMENTS, "picture:1": "vis 4\nfill 1,1\nend\n" };
const NEW_ROOM = { ...NEW_PICTURE, "logic:1": ROOM(2) };

function compile(documents: Readonly<Record<string, string>>) {
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const sources = Object.fromEntries(
    Object.entries(documents)
      .filter(([key]) => key.startsWith("logic:"))
      .map(([key, text]) => [key.slice(6), text]),
  );
  return {
    files: Object.fromEntries(compiled.files()),
    profile: "2.936" as const,
    sources,
    sourceBindings: {},
    buildId: compiled.build.identity.buildId,
    revision: compiled.build.identity.revision,
    origins: [],
    documents: writeProjectWorkspace(compiled.documents()),
    documentId: projectDocumentId(compiled.documents(), sha256Hex),
  };
}

/** The game open in Create, a while into room 1. */
async function create(t: TestContext) {
  const control: WorkerControl[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => {
      control.push(message);
      if (message.type === "historyBatch")
        onWorkerMessage(ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
    },
    presentation: () => {},
    now: () => now,
    seedWord: () => 4711,
  });
  installDebugController(ctx, createDebugController(ctx));
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());
  const send = (message: WorkerInbound) => onWorkerMessage(ctx, message);
  const first = compile(DOCUMENTS);
  send({
    type: "boot",
    files: first.files,
    words: [["look", 10]],
    profile: "2.936",
    projectMode: "create",
    projectDocuments: first.documents,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const tick = (polls = 1) => {
    for (let i = 0; i < polls; i++) {
      now += 50;
      ctx.fns.hostTick();
    }
  };
  tick(40);
  assert.equal(ctx.run.engine!.vars[0], 1);
  let id = 100;
  const update = (documents: Readonly<Record<string, string>>, launch?: RoomLaunchRequest) => {
    const lane = ctx.run.projectAdmission!;
    send({
      type: "previewUpdate",
      id: ++id,
      runToken: lane.runToken,
      expected: projectAdmissionIdentity(ctx, lane)!,
      candidate: compile(documents),
      mode: launch ? "reenter" : "keep",
      ...(launch ? { launch } : {}),
    });
    ctx.fns.stopTimers();
    const result = control.findLast((message) => message.type === "previewUpdateResult");
    assert.ok(result?.type === "previewUpdateResult");
    assert.equal(result.status, "committed", result.reason);
  };
  const cycles = (count: number) => {
    const end = ctx.run.cycle.cycleCount + count;
    for (let polls = 0; ctx.run.cycle.cycleCount < end && polls < 500; polls++) tick();
  };
  const segments = () => {
    ctx.fns.historyFlush();
    return collectSegments(control);
  };
  return { ctx, control, send, tick, update, cycles, segments };
}

/** The room of the game's own state, as Update and restart asks for it. */
const restart = (room = 1): RoomLaunchRequest => ({ room, beginning: false, fromMyGame: false });

/** Everything a player could tell two games apart by; the count of taken changes is not part of it. */
function game(ctx: WorkerContext) {
  const engine = ctx.run.engine!;
  const { text, visual } = engine.getPresentation();
  return {
    vars: [...engine.vars],
    flags: [...engine.flags],
    random: ctx.run.rng,
    sound: engine.captureReplayState(true).sound,
    window: engine.modalKind,
    text: decodeTextRows(text),
    screen: visual.slice(),
    priority: engine.getPictureSurface().priority.slice(),
    state: { ...engine.readState(), patchGeneration: 0 },
  };
}
const picture = (ctx: WorkerContext) => ctx.run.engine!.getPictureSurface().visual[161];
const image = (ctx: WorkerContext) => ctx.run.engine!.recordingImage();

const moments: [string, (h: Awaited<ReturnType<typeof create>>) => void][] = [
  ["while its sound plays", () => {}],
  [
    "with words, a key and a click still waiting",
    ({ send }) => {
      send({ type: "input", text: "look" });
      send({ type: "key", code: 0x4800 });
      send({ type: "click", x: 40, y: 40, button: 0 } as unknown as WorkerInbound);
    },
  ],
  [
    "under a message",
    ({ ctx, send, cycles }) => {
      send({ type: "input", text: "look" });
      cycles(2);
      assert.equal(ctx.run.engine!.modalKind, "print");
    },
  ],
  [
    "in a LOGIC that never returns",
    ({ ctx, tick }) => {
      ctx.run.engine!.flags[90] = 1;
      tick(400);
      assert.equal(ctx.run.engine!.repeatingLogic, 0);
    },
  ],
];
for (const [when, act] of moments)
  for (const room of [1, 2])
    test(`Update and restart ${when} enters room ${room} as a new stretch of the timeline would`, async (t) => {
      const today = await create(t);
      const same = await create(t);
      act(today);
      act(same);
      const before = same.segments().length;
      // A chosen state, even an empty one, starts a stretch of its own.
      today.update(NEW_ROOM, { ...restart(room), state: {} });
      same.update(NEW_ROOM, restart(room));
      assert.equal(today.segments().length, before + 1);
      assert.equal(same.segments().length, before, "the timeline goes on in the same stretch");
      same.cycles(1);
      assert.deepEqual(game(same.ctx), game(today.ctx));
      today.cycles(40);
      same.cycles(40);
      assert.deepEqual(game(same.ctx), game(today.ctx));
      assert.equal(picture(same.ctx), room === 1 ? 4 : 2);
    });

test("the timeline plays every restart in a row to the same game, byte for byte", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE, restart());
  h.cycles(7);
  h.update(NEW_ROOM);
  h.cycles(3);
  h.update({ ...NEW_ROOM, "picture:2": "vis 5\nfill 1,1\nend\n" }, restart(2));
  h.cycles(90);
  const recorded = h.segments();
  assert.equal(recorded.length, 1);
  const drive = replayHistorySegment(recorded[0]!);
  assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
  assert.deepEqual(game(drive.ctx), game(h.ctx));
  assert.deepEqual(image(drive.ctx), image(h.ctx));
  assert.deepEqual(
    recorded[0]!.marks.map(({ room, via }) => [room, via]),
    [
      [1, "boot"],
      [1, "reenter"],
      [2, "reenter"],
    ],
  );
});

test("Resume from here works before and after an Update that restarted the room", async (t) => {
  const h = await create(t);
  h.cycles(5);
  h.update(NEW_ROOM, restart());
  const at = h.ctx.run.cycle.tickCount;
  h.cycles(30);
  const recording = validateHistoryRecording(
    JSON.parse(
      JSON.stringify({
        version: 3,
        identity: { project: testProjectId("restart"), revision: testRevision("restart") },
        profile: "2.936",
        resourceSet: h.segments()[0]!.boot.resourceSet,
        startedAt: 0,
        segments: h.segments(),
      } satisfies HistoryRecording),
    ),
  );
  h.send({ type: "pause", paused: true });
  const start = recording.segments[0]!.events.find(
    ({ cause }) => cause.kind === "projectImage",
  )!.tick;
  assert.ok(start > 0 && start <= at);
  for (const [index, [tick, color, visit]] of (
    [
      [start - 4, 1, 1],
      [start + 8, 4, 2],
    ] as const
  ).entries()) {
    h.send({ type: "historyViewStart", id: 10 + index, recording, segment: 0, tick });
    const view = h.control.findLast((message) => message.type === "historyView");
    assert.ok(view?.type === "historyView" && view.canResume, JSON.stringify(view?.error));
    h.send({
      type: "historyViewTake",
      id: 20 + index,
      generation: view.generation,
      segment: 0,
      tick: view.tick,
      seq: view.seq,
    });
    const taken = h.control.findLast((message) => message.type === "historyTaken");
    assert.ok(taken?.type === "historyTaken" && taken.ok, JSON.stringify(taken));
    h.ctx.fns.stopTimers();
    assert.deepEqual([picture(h.ctx), h.ctx.run.engine!.vars[81]], [color, visit]);
  }
});

const own: [string, (h: Awaited<ReturnType<typeof create>>) => RoomLaunchRequest][] = [
  ["its own flags", () => ({ ...restart(), state: { flags: { "70": true } } })],
  ["its own items", () => ({ ...restart(), state: { items: { "1": 255 } } })],
  ["a start from the beginning", () => ({ ...restart(), beginning: true })],
  [
    "the hero at an edge, which the entry would place again",
    ({ ctx }) => {
      ctx.run.engine!.vars[2] = 2;
      return restart();
    },
  ],
  [
    "a test being recorded",
    ({ ctx, send }) => {
      send({ type: "startRecording", id: 70 });
      assert.ok(ctx.run.recording.recording);
      return restart();
    },
  ],
  [
    "the debugger attached",
    ({ ctx }) => {
      ctx.fns.onDebugAttach({ type: "debugAttach", id: 80 });
      return restart();
    },
  ],
];
for (const [what, launch] of own)
  test(`Update and restart with ${what} ends the stretch of the timeline it left`, async (t) => {
    const h = await create(t);
    assert.equal(h.segments().at(-1)!.end, undefined);
    h.update(NEW_ROOM, launch(h));
    h.cycles(3);
    assert.ok(h.segments()[0]!.end, "the next stretch starts from the game it left");
    assert.equal(picture(h.ctx), 4);
  });
