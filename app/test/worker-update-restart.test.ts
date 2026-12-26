/** Player rule: Undo rewind goes back through Updates, and an Update that restarts the room shows the room's new parts. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  create,
  DOCUMENTS,
  game,
  image,
  NEW_PICTURE,
  NEW_ROOM,
  picture,
  restart,
  stored,
} from "./updated-game.ts";
import { replayHistorySegment } from "./worker-ctx.ts";
import { readProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import type { RoomLaunchRequest } from "../src/worker/roomLaunch.ts";
import type { WorkerInbound } from "../src/worker/workerProtocol.ts";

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
      assert.deepEqual(game(same.ctx), game(today.ctx));
      today.cycles(40);
      same.cycles(40);
      assert.deepEqual(game(same.ctx), game(today.ctx));
      assert.equal(picture(same.ctx), room === 1 ? 4 : 2);
    });

/** Play the only stretch from its start and from every moment it can start at; each ends in this game. */
function playsTheSame(h: Awaited<ReturnType<typeof create>>): void {
  const recorded = h.segments();
  assert.equal(recorded.length, 1, "the timeline continues in the same stretch");
  for (const anchor of [undefined, ...recorded[0]!.anchors.keys()]) {
    const drive = replayHistorySegment(recorded[0]!, anchor === undefined ? {} : { anchor });
    assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
    assert.deepEqual(game(drive.ctx), game(h.ctx));
    assert.deepEqual(image(drive.ctx), image(h.ctx));
  }
}

const heardSince = (h: Awaited<ReturnType<typeof create>>, from: number) =>
  h.heard
    .slice(from)
    .filter(({ type }) => ["roomTransition", "frame", "hostRequest", "error"].includes(type));

for (const paused of [false, true])
  for (const room of [1, 2])
    test(`an Update that starts room ${room} shows it at once${paused ? " while the game is paused" : ""}`, async (t) => {
      const h = await create(t);
      h.send({ type: "pause", paused });
      const from = h.heard.length;
      const color = room === 1 ? 4 : 6;
      h.update({ ...NEW_ROOM, "picture:2": "vis 6\nfill 1,1\nend\n" }, restart(room));
      const heard = heardSince(h, from);
      const entered = heard.find((message) => message.type === "roomTransition");
      assert.ok(entered?.type === "roomTransition" && entered.to === room);
      // The page keeps a room's small picture from the frames of its entry.
      const frames = heard.filter(
        (message) =>
          message.type === "frame" &&
          message.cycle === entered.cycle &&
          message.patchGeneration === entered.patchGeneration,
      );
      assert.ok(frames.length > 0);
      for (const frame of frames)
        assert.equal(frame.type === "frame" && frame.visual[100 * 160 + 10], color);
      const { cycleCount } = h.ctx.run.cycle;
      h.tick(20);
      assert.equal(h.ctx.run.cycle.cycleCount === cycleCount, paused, "a paused game waits again");

      // The timeline's mark for the room leads to a moment that shows the room.
      const recording = stored(h.segments());
      const mark = recording.segments[0]!.marks.at(-1)!;
      assert.equal(mark.room, room);
      h.send({ type: "pause", paused: true });
      h.send({ type: "historyViewStart", id: 9, recording, segment: 0, tick: mark.tick });
      const view = h.control.findLast((message) => message.type === "historyView");
      assert.ok(view?.type === "historyView" && view.error === null);
      const seen = h.heard.findLast((message) => message.type === "frame");
      assert.equal(seen?.type === "frame" && seen.visual[100 * 160 + 10], color);
    });

for (const paused of [false, true])
  test(`the timeline plays an Update into another room to the same game${paused ? " that was paused" : ""}`, async (t) => {
    const h = await create(t);
    h.send({ type: "key", code: 0x4800 });
    h.tick(650);
    h.send({ type: "pause", paused });
    h.update(NEW_ROOM, restart(2));
    h.tick(30);
    h.send({ type: "pause", paused: false });
    h.tick(700);
    playsTheSame(h);
  });

test("a room that stops on an error in its first pass says so at once", async (t) => {
  const h = await create(t);
  const from = h.heard.length;
  const broken = "if (isset(f5)) { random(77,77,v86); load.pic(v86); } return;";
  h.update({ ...DOCUMENTS, "logic:2": broken }, restart(2));
  const error = heardSince(h, from).find((message) => message.type === "error");
  assert.ok(error?.type === "error" && error.message.includes("picture resource 77"));
  assert.equal(error.fault?.logic, 2);
  assert.ok(h.ctx.run.cycle.stopped);
  const [recorded] = h.segments();
  assert.equal(recorded!.end?.reason, "quit", "the stretch ends before the pass that stopped");
  const drive = replayHistorySegment(recorded!);
  assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
});

for (const paused of [false, true])
  test(`a game that stops when an Update breaks the start of its room can go on from just before${paused ? ", also when it was paused" : ""}`, async (t) => {
    const h = await create(t);
    h.cycles(5);
    h.send({ type: "pause", paused });
    const before = structuredClone(game(h.ctx));
    const broken = "if (isset(f5)) { random(77,77,v86); load.pic(v86); } return;";
    h.update({ ...DOCUMENTS, "logic:1": broken }, restart());
    assert.ok(h.ctx.run.cycle.stopped);
    h.send({ type: "pause", paused: true });

    const recording = stored(h.segments());
    const { tick } = recording.segments[0]!.end!;
    h.send({ type: "historyViewStart", id: 9, recording, segment: 0, tick });
    const view = h.control.findLast((message) => message.type === "historyView");
    assert.ok(view?.type === "historyView" && view.error === null);
    assert.ok(view.canResume, "Undo start over and Resume from here work at the end");
    h.send({ type: "historyRetain", id: 10 });
    const kept = h.control.findLast((message) => message.type === "historyRetained");
    assert.ok(kept?.type === "historyRetained" && kept.boot, "Undo rewind has a moment to keep");
    const { generation, seq } = view;
    h.send({ type: "historyViewTake", id: 11, generation, segment: 0, tick, seq });
    assert.deepEqual(game(h.ctx), before);
    // What the creator wrote stays in the game.
    assert.equal(readProjectWorkspace(h.ctx.boot.project!.documents)["logic:1"], broken);
  });

for (const [what, entry, answer] of [
  ["a question", 'get.string(s1, "Name?", 5, 5, 10);', "Ada"],
  ["a room that the Agent makes", "new.room(9);", undefined],
] as const)
  test(`a room whose first pass waits for ${what} asks at once`, async (t) => {
    const h = await create(t, { authorRooms: true });
    h.send({ type: "key", code: 0x4800 });
    h.tick(650);
    const from = h.heard.length;
    const room = DOCUMENTS["logic:2"]!.replace("  show.pic();", `  show.pic();\n  ${entry}`);
    h.update({ ...DOCUMENTS, "logic:2": room }, restart(2));
    const request = heardSince(h, from).find((message) => message.type === "hostRequest");
    assert.ok(request?.type === "hostRequest");
    assert.equal(request.op, answer === undefined ? "room" : "getstring");
    assert.equal(picture(h.ctx), 2);
    h.tick(20);
    if (answer === undefined) return;
    const { generation, id } = request;
    h.send({ type: "hostAnswer", generation, id, response: answer });
    h.tick(700);
    playsTheSame(h);
  });

test("the timeline plays every restart in a row to the same game, byte for byte", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE, restart());
  h.cycles(7);
  const elsewhere = { "picture:2": "vis 5\nfill 1,1\nend\n" };
  h.update({ ...NEW_PICTURE, ...elsewhere });
  h.cycles(3);
  h.update({ ...NEW_ROOM, ...elsewhere }, restart(2));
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
  const recording = stored(h.segments());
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

// The sources kept with the timeline belong to one version of the game. A later version without its
// own must not get them, or they would replace what the creator wrote for it.
for (const segment of [0, 1])
  test(`Resume from here never takes older sources than its Update${segment ? " in a timeline of its own" : ""}`, async (t) => {
    const h = await create(t);
    h.send({ type: "authoring", snapshot: { sources: "first" } });
    h.cycles(20);
    const before = h.ctx.run.cycle.tickCount - h.ctx.history.tickBase;
    h.cycles(20);
    h.update(NEW_ROOM, segment ? { ...restart(), state: { flags: { "70": true } } } : restart());
    h.cycles(20);
    const after = h.ctx.run.cycle.tickCount - h.ctx.history.tickBase;
    h.cycles(20);
    h.send({ type: "authoring", snapshot: { sources: "second" } });
    h.cycles(20);
    const own = h.ctx.run.cycle.tickCount - h.ctx.history.tickBase;
    h.send({ type: "pause", paused: true });
    const recording = stored(h.segments());
    assert.equal(recording.segments.length, segment + 1);
    const taken = ([0, segment, segment] as const).map((at, index) => {
      const tick = [before, after, own][index]!;
      h.send({ type: "historyViewStart", id: 10, recording, segment: at, tick });
      const view = h.control.findLast((message) => message.type === "historyView");
      assert.ok(view?.type === "historyView" && view.canResume, JSON.stringify(view?.error));
      const { generation, seq } = view;
      h.send({ type: "historyViewTake", id: 20, generation, segment: at, tick: view.tick, seq });
      h.ctx.fns.stopTimers();
      const reply = h.control.findLast((message) => message.type === "historyTaken");
      assert.ok(reply?.type === "historyTaken" && reply.ok, JSON.stringify(reply));
      return reply.session;
    });
    assert.deepEqual(taken, [{ sources: "first" }, undefined, { sources: "second" }]);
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
    "a game that stopped on an error",
    ({ ctx, update }) => {
      const source = "if (isset(f5)) { random(77,77,v86); load.pic(v86); } return;";
      update({ ...NEW_ROOM, "logic:1": source }, restart());
      assert.ok(ctx.run.cycle.stopped);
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

// A room that draws a sign into its picture once, when it starts.
const SIGN = {
  ...DOCUMENTS,
  "logic:1": DOCUMENTS["logic:1"]!.replace(
    "  show.pic();",
    "  load.view(3);\n  add.to.pic(3, 0, 0, 60, 100, 15, 4);\n  show.pic();",
  ),
  "view:3": JSON.stringify({
    loops: [{ cels: [{ width: 4, height: 4, pixels: Array<number>(16).fill(12) }] }],
  }),
};
for (const way of ["reenter", "ordinary"] as const)
  test(`the timeline plays ${way === "reenter" ? "Update and restart" : "Update"} to the same game where a room draws a sign into its changed picture`, async (t) => {
    const h = await create(t, { documents: SIGN });
    // A key and some play first, so that the timeline has a middle point on each side.
    h.send({ type: "key", code: 0x4800 });
    h.tick(650);
    h.update({ ...SIGN, "picture:1": NEW_PICTURE["picture:1"] }, restart(), way);
    h.cycles(1);
    const seen = () => h.ctx.run.engine!.getPictureSurface().visual[100 * 160 + 61];
    assert.deepEqual([picture(h.ctx), seen()], [4, 12]);
    assert.equal(h.ctx.run.engine!.vars[83], way === "reenter" ? 2 : 1, "times the room started");
    h.tick(700);
    const recorded = h.segments();
    assert.equal(recorded.length, 1, "the timeline goes on in the same stretch");
    const { anchors, events } = recorded[0]!;
    const at = events.find(({ cause }) => cause.kind === "projectImage")!.seq;
    assert.ok(anchors.some(({ seq }) => seq <= at) && anchors.some(({ seq }) => seq > at));
    for (const anchor of [undefined, ...anchors.keys()]) {
      const drive = replayHistorySegment(recorded[0]!, anchor === undefined ? {} : { anchor });
      assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
      assert.deepEqual(game(drive.ctx), game(h.ctx));
      assert.deepEqual(image(drive.ctx), image(h.ctx));
    }
  });
