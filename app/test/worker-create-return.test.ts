import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  collectSegments,
  gameContainer,
  replayHistorySegment,
  workerHarness,
} from "./worker-ctx.ts";
import { historySyncDigest } from "../../src/agent/history.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { enterProjectCreate, projectAdmissionIdentity } from "../src/worker/projectAdmission.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { openContainer } from "../../src/container/container.ts";
import { buildView } from "../../src/view/view.ts";
import { buildSound } from "../../src/sound/build.ts";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { installProjectRestart } from "../src/worker/projectRestart.ts";
import { followRooms } from "../src/worker/resumePoint.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { openHistoryDrive } from "../src/worker/historyDrive.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { createContainer } from "../../src/container/container.ts";
import { createEngineHost } from "../src/worker/host.ts";
import type { WorkerControl, WorkerInbound } from "../src/worker/workerProtocol.ts";

test("Play names what is missing when its room cannot start, and starts the room again for an item or a kept place that is gone", (t) => {
  const cached = gameContainer(
    [
      "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
      'if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();load.view(0);load.sound(0);sound(0,f60);set.scan.start();}print("Moment");return;',
      "return;",
    ],
    (c) => {
      c.putResource("picture", 1, Uint8Array.of(0xff));
      c.putResource(
        "view",
        0,
        buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
      );
      c.putResource(
        "sound",
        0,
        buildSound([{ notes: [{ duration: 1000, freqDivisor: 226, attenuation: 0 }] }]),
      );
      c.putFile("OBJECT", buildObjectFile([{ name: "key", startingRoom: 1 }]));
    },
  );
  for (const cause of ["view", "sound", "profile", "room", "object", "scan"] as const) {
    const { ctx, control } = workerHarness(openContainer(cached.files));
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.tickEngine();
    enter(ctx);
    const changed = openContainer(cached.files);
    if (cause === "view" || cause === "sound")
      changed.putResources([{ kind: cause, num: 0, payload: null }]);
    if (cause === "room") changed.putResources([{ kind: "logic", num: 1, payload: null }]);
    if (cause === "object") changed.putFile("OBJECT", buildObjectFile([]));
    if (cause === "scan")
      changed.putResource("logic", 1, assembleLogic("return;", { dictionary: new Map() }).payload);
    installProjectRestart(
      ctx,
      new Engine(
        changed,
        ctx.host,
        new Map(),
        cause === "profile" ? { profile: PROFILES["2.917"] } : {},
      ),
    );
    const prior = ctx.run;
    onWorkerMessage(ctx, { type: "projectPlay", id: 20 });
    const reply = control.findLast((m) => m.type === "projectPlayed");
    assert.ok(reply?.type === "projectPlayed", cause);
    if (cause === "object" || cause === "scan") {
      assert.deepEqual([reply.ok, reply.restartedRoom], [true, 1], cause);
      assert.equal(ctx.run.progress.mode, "play");
      assert.deepEqual(ctx.run.engine!.containerFiles, changed.files);
      continue;
    }
    assert.ok(!reply.ok, cause);
    const names = {
      view: "VIEW 0 was removed",
      sound: "SOUND 0 was removed",
      profile: "interpreter profile changed",
      room: "Room 1 needs a LOGIC",
    };
    assert.ok(reply.reason?.includes(names[cause]), `${cause}: ${reply.reason}`);
    assert.match(reply.reason!, /Choose Restart/);
    assert.equal(ctx.run, prior, cause);
  }
});

const MOMENT = [
  "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
  'if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();print("Play moment");}increment(v80);return;',
];
function game() {
  return gameContainer([...MOMENT, 'set(f220);print("Death");return;'], (c) =>
    c.putResource("picture", 1, Uint8Array.of(0xff)),
  );
}

function enter(ctx: ReturnType<typeof workerHarness>["ctx"]) {
  ctx.boot.createAllowed = true;
  enterProjectCreate(ctx, { type: "projectCreate", id: 1, documents: writeProjectWorkspace({}) });
}

test("Create captures an undrawn game and returns to its exact running state", (t) => {
  const { ctx, control } = workerHarness(gameContainer(["assignn(v80,42);accept.input();return;"]));
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.tickEngine();
  const before = ctx.run.engine!.readState();
  enter(ctx);
  const grant = control.findLast((m) => m.type === "projectCreated");
  assert.ok(
    grant?.type === "projectCreated" && grant.grant,
    grant?.reason ?? "Create grant missing",
  );
  ctx.run.engine!.vars[80] = 99;
  onWorkerMessage(ctx, { type: "projectPlay", id: 2 });
  assert.ok(control.findLast((m) => m.type === "projectPlayed")?.ok);
  assert.equal(ctx.run.engine!.vars[80], 42);
  assert.deepEqual(ctx.run.engine!.readState(), before);
  assert.equal(ctx.run.engine!.autosaveImage(), null);
});

test("returning from Create keeps the room-generation setting changed there", (t) => {
  for (const enabled of [true, false]) {
    const { ctx, control } = workerHarness(
      gameContainer(["assignn(v80,42);accept.input();return;"]),
    );
    t.after(() => ctx.fns.stopTimers());
    ctx.boot.authorRooms = !enabled;
    ctx.fns.tickEngine();
    enter(ctx);
    onWorkerMessage(ctx, { type: "authorRooms", enabled });
    onWorkerMessage(ctx, { type: "projectPlay", id: 2 });
    assert.ok(control.findLast((message) => message.type === "projectPlayed")?.ok);
    assert.equal(ctx.boot.authorRooms, enabled);
    assert.equal(typeof ctx.host.prepareRoom, enabled ? "function" : "undefined");
    assert.equal(ctx.run.engine!.vars[80], 42);
  }
});

test("Create boot excludes the first later death progress entry and pagehide flush", async (t) => {
  const { ctx, presentation, control } = workerHarness(game());
  t.after(() => ctx.fns.stopTimers());
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(game().files),
    words: [],
    projectMode: "create",
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  ctx.run.engine!.flags[220] = 1;
  ctx.fns.tickEngine();
  assert.equal(ctx.fns.autosave(true), false);
  ctx.fns.onFlush({ type: "flush", id: 2 });
  assert.ok(control.findLast((m) => m.type === "flushed")?.temporary);
  assert.equal(presentation.filter((m) => m.type === "autosave").length, 0);
});

test("leaving Create restores the Play print continuation and RNG", (t) => {
  const { ctx, control } = workerHarness(game());
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.tickEngine();
  ctx.run.rng.word = 0;
  const image = ctx.run.engine!.recordingImage();
  const replay = ctx.run.engine!.captureReplayState();
  enter(ctx);
  ctx.fns.onPlayHere({
    type: "playHere",
    id: 2,
    room: 2,
    x: 0,
    y: 0,
    launch: { state: { seed: 58235 } },
  });
  assert.ok(control.findLast((m) => m.type === "playedHere")?.ok);
  onWorkerMessage(ctx, { type: "projectPlay" });
  assert.deepEqual(ctx.run.engine!.recordingImage(), image);
  assert.deepEqual(ctx.run.engine!.captureReplayState(), replay);
  assert.equal(ctx.run.rng.word, 0);
  assert.equal(ctx.run.engine!.modalKind, "print");
});

test("a paused Play moment stays paused after Create while the page holds its pause", (t) => {
  const { ctx } = workerHarness(game());
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.tickEngine();
  onWorkerMessage(ctx, { type: "pause", paused: true });
  const image = ctx.run.engine!.recordingImage();
  enter(ctx);
  ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
  // The page owns the pause; app/test/worker-room-show.test.ts covers its release.
  onWorkerMessage(ctx, { type: "projectPlay" });
  assert.equal(ctx.run.cycle.paused, true);
  ctx.fns.stepHostTick(ctx.ports.now() + 2_000);
  assert.deepEqual(ctx.run.engine!.recordingImage(), image);
});

test("Back repeatedly restores the Create entry point, including after another Launch", (t) => {
  const { ctx, control } = workerHarness(game());
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.tickEngine();
  const image = ctx.run.engine!.recordingImage();
  enter(ctx);
  for (let id = 3; id < 5; id++) {
    ctx.fns.onPlayHere({ type: "playHere", id, room: 2, x: 0, y: 0, launch: {} });
    ctx.fns.onPlayHere({ type: "playHere", id: id + 10, room: 1, x: 0, y: 0, visit: "back" });
    assert.ok(control.findLast((m) => m.type === "playedHere")?.ok);
    assert.deepEqual(ctx.run.engine!.recordingImage(), image);
  }
});

// The page owns the pause: a run rebuilt from the captured moment never
// restores a pause the page no longer shows, which froze a game shown running.
test("Back, From my game and Restart follow the page's pause, not the captured one", (t) => {
  for (const pageHolds of [false, true]) {
    const { ctx } = workerHarness(game());
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.tickEngine();
    onWorkerMessage(ctx, { type: "pause", paused: !pageHolds });
    enter(ctx);
    onWorkerMessage(ctx, { type: "pause", paused: pageHolds });
    for (const request of [{ visit: "back" as const }, { launch: { fromMyGame: true } }]) {
      ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 1, x: 0, y: 0, ...request });
      assert.equal(ctx.run.cycle.paused, pageHolds, JSON.stringify(request));
    }
    onWorkerMessage(ctx, { type: "projectPlay", restart: true });
    assert.equal(ctx.run.cycle.paused, pageHolds, "Restart");
  }
});

for (const logic of [0, 1]) {
  /** Create opened with the message open; LOGIC changed; another room visited; then Play. */
  const played = (t: TestContext, change: (source: string) => string) => {
    const clock = { now: 0 };
    const { ctx, control, presentation } = workerHarness(game(), () => clock.now);
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.tickEngine();
    enter(ctx);
    const changed = game();
    changed.putResource(
      "logic",
      logic,
      assembleLogic(change(MOMENT[logic]!), { dictionary: new Map() }).payload,
    );
    const update = ctx.run.engine!.preparePreviewUpdate({ files: changed.files });
    ctx.run.engine!.commitPreviewUpdate(update, { messageWaiting: true });
    ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
    onWorkerMessage(ctx, { type: "projectPlay", id: 3 });
    const reply = control.findLast((m) => m.type === "projectPlayed");
    assert.ok(reply?.type === "projectPlayed" && reply.ok, JSON.stringify(reply));
    assert.equal(ctx.run.progress.mode, "play");
    assert.deepEqual(ctx.run.engine!.containerFiles, changed.files);
    return { ctx, control, presentation, reply, clock };
  };

  test(`Play keeps the open message for a change to LOGIC ${logic} that the room does not show`, (t) => {
    const { ctx, control, presentation, reply, clock } = played(t, (source) =>
      source.replace(/return;$/, "assignn(v81,9);return;"),
    );
    assert.equal(reply.restartedRoom, undefined);
    let engine = ctx.run.engine!;
    assert.equal(engine.modalKind, "print");
    assert.deepEqual([engine.vars[0], engine.vars[80], engine.vars[81]], [1, 0, 0]);
    const saves = () => presentation.filter((m) => m.type === "autosave").length;
    assert.equal(saves(), 1, "until the message closes, the moment before Create stays saved");
    // Create opens on that message again, and Play comes back to it again.
    enter(ctx);
    assert.equal(ctx.run.progress.mode, "create");
    onWorkerMessage(ctx, { type: "projectPlay", id: 5 });
    const again = control.findLast((m) => m.type === "projectPlayed");
    assert.ok(again?.type === "projectPlayed" && again.ok, JSON.stringify(again));
    engine = ctx.run.engine!;
    assert.deepEqual([engine.modalKind, engine.vars[80], engine.vars[81]], ["print", 0, 0]);
    assert.equal(saves(), 1);
    onWorkerMessage(ctx, { type: "dismissPrint" });
    for (; clock.now < 1000; clock.now += 50) ctx.fns.hostTick();
    assert.equal(saves(), 2, "then Play is saved on the changed game");
    assert.equal(engine.modalKind, null, "the message was shown once");
    assert.ok(engine.vars[80]! > 0, "the pass that waited went on");
    assert.equal(engine.vars[81], 9, "and the change is in the game");
    onWorkerMessage(ctx, { type: "flush", id: 4 });
    const replayed = replayHistorySegment(collectSegments(control).at(-1)!);
    assert.deepEqual([replayed.error, replayed.diverged], [null, null]);
    assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(engine));
  });

  test(`Play starts the room again for a change to LOGIC ${logic} that the room shows`, (t) => {
    const { ctx, reply } = played(t, () => "assignn(v81,9);return;");
    assert.equal(reply.restartedRoom, 1);
    ctx.fns.tickEngine();
    assert.deepEqual([ctx.run.engine!.modalKind, ctx.run.engine!.vars[81]], [null, 9]);
  });
}

const WINDOWS = {
  "an item": ["showObj", "load.view(0);show.obj(0);"],
  "the inventory": ["inventory", "status();"],
  "the priority screen": ["showPri", "show.pri.screen();"],
} as const;
for (const [what, [kind, open]] of Object.entries(WINDOWS))
  test(`Play keeps ${what} open for a change to another room`, (t) => {
    const clock = { now: 0 };
    const room = `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();${open}}increment(v80);return;`;
    const files = (other: string) =>
      gameContainer([MOMENT[0]!, room, other], (c) => {
        c.putResource("picture", 1, Uint8Array.of(0xff));
        c.putResource(
          "view",
          0,
          buildView({
            loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }],
            description: "A key",
          }),
        );
        c.putFile("OBJECT", buildObjectFile([{ name: "key", startingRoom: 255 }]));
      });
    const { ctx, control } = workerHarness(files("return;"), () => clock.now);
    t.after(() => ctx.fns.stopTimers());
    const play = (polls: number) => {
      for (let i = 0; i < polls; i++) {
        clock.now += 50;
        ctx.fns.hostTick();
      }
    };
    play(3);
    const shown = () => {
      const { text, windowOverlay, visual } = ctx.run.engine!.getPresentation();
      return [ctx.run.engine!.modalKind, text, windowOverlay, visual, ctx.run.engine!.vars[80]];
    };
    const before = structuredClone(shown());
    assert.equal(before[0], kind);
    enter(ctx);
    const changed = files("assignn(v81,9);return;");
    ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
    const now = ctx.run.engine!;
    assert.equal(
      now.commitPreviewUpdate(now.preparePreviewUpdate({ files: changed.files })).status,
      "committed",
    );
    onWorkerMessage(ctx, { type: "projectPlay", id: 3 });
    const reply = control.findLast((m) => m.type === "projectPlayed");
    assert.ok(reply?.type === "projectPlayed" && reply.ok, JSON.stringify(reply));
    assert.equal(reply.restartedRoom, undefined);
    assert.deepEqual(shown(), before);
    assert.deepEqual(ctx.run.engine!.containerFiles, changed.files);
    onWorkerMessage(ctx, { type: "dismissPrint" });
    play(40);
    assert.equal(ctx.run.engine!.modalKind, null);
    assert.ok(ctx.run.engine!.vars[80]! > (before[4] as number), "the game continues");
    onWorkerMessage(ctx, { type: "flush", id: 4 });
    const replayed = replayHistorySegment(collectSegments(control).at(-1)!);
    assert.deepEqual([replayed.error, replayed.diverged], [null, null]);
    assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
  });

for (const way of ["Play", "From my game"] as const)
  test(`${way} shows a room that starts again at once while the game is paused`, (t) => {
    const files = (color: number, items: { name: string; startingRoom: number }[]) =>
      gameContainer(
        [MOMENT[0]!, "if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();}return;", "return;"],
        (c) => {
          c.putResource("picture", 1, Uint8Array.of(0xf0, color, 0xf8, 10, 10, 0xff));
          c.putFile("OBJECT", buildObjectFile(items));
        },
      );
    const clock = { now: 0 };
    const { ctx, control, presentation } = workerHarness(
      files(1, [{ name: "key", startingRoom: 1 }]),
      () => clock.now,
    );
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.tickEngine();
    enter(ctx);
    // The moment holds an item that is gone, so its room starts again.
    installProjectRestart(ctx, new Engine(files(4, []), ctx.host, new Map(), {}));
    onWorkerMessage(ctx, { type: "pause", paused: true });
    if (way === "Play") onWorkerMessage(ctx, { type: "projectPlay", id: 3 });
    else {
      const launch = { fromMyGame: true };
      ctx.fns.onPlayHere({ type: "playHere", id: 3, room: 1, x: 0, y: 0, launch });
    }
    const frame = presentation.findLast((m) => m.type === "frame");
    assert.equal(frame?.type === "frame" && frame.visual[100 * 160 + 10], 4);
    assert.equal(ctx.run.cycle.paused, true);
    const poll = () => {
      clock.now += 50;
      ctx.fns.hostTick();
    };
    poll();
    onWorkerMessage(ctx, { type: "pause", paused: false });
    for (let i = 0; i < 10; i++) poll();
    onWorkerMessage(ctx, { type: "flush", id: 4 });
    const replayed = replayHistorySegment(collectSegments(control).at(-1)!);
    assert.deepEqual([replayed.error, replayed.diverged], [null, null]);
    assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
  });

test("Create entry refuses a pending host question before granting edits", (t) => {
  const { ctx, control } = workerHarness(gameContainer(['get.num("Number?",v80);return;']));
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.tickEngine();
  enter(ctx);
  const reply = control.findLast((m) => m.type === "projectCreated");
  assert.ok(reply?.type === "projectCreated" && !reply.grant);
  assert.match(reply.reason!, /Finish the game's question/);
});

for (const history of [false, true]) {
  test(`leaving Create refuses an active ${history ? "history" : "walkthrough"} replay before autosaving`, (t) => {
    const { ctx, control, presentation } = workerHarness(game());
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.tickEngine();
    enter(ctx);
    ctx.boot.currentBootFiles = new Map(game().files);
    ctx.boot.currentDictionary = new Map();
    ctx.fns.onResetReplay({ type: "resetReplay", seed: 0, rngVersion: 2 });
    ctx.replay.historyReplay = history;
    ctx.fns.tickEngine();
    ctx.run.engine!.vars[80] = 199;
    const prior = ctx.run;
    presentation.length = 0;
    for (const restart of [false, true]) {
      onWorkerMessage(ctx, { type: "projectPlay", id: 90, restart });
      const reply = control.findLast((m) => m.type === "projectPlayed");
      assert.ok(reply?.type === "projectPlayed" && !reply.ok);
      assert.match(reply.reason!, /Leave the replay or history view first/);
      assert.equal(ctx.run, prior);
      ctx.fns.onFlush({ type: "flush", id: 91 });
      assert.equal(presentation.filter((m) => m.type === "autosave").length, 0);
    }
  });
}

test("leaving Create refuses the separate history-view drive before autosaving", (t) => {
  const { ctx, control, presentation } = workerHarness(game());
  t.after(() => {
    ctx.fns.onHistoryViewEnd();
    ctx.fns.stopTimers();
  });
  ctx.fns.tickEngine();
  enter(ctx);
  const boot = ctx.fns.historySnapshot(true)!;
  ctx.view.drive = openHistoryDrive(
    { id: "view", boot, events: [], anchors: [], marks: [], sync: [] },
    createWorkerContext,
  );
  assert.equal(ctx.view.drive.error, null);
  assert.ok(ctx.view.drive.ctx.run.engine instanceof Engine);
  ctx.view.drive.ctx.run.engine.vars[80] = 199;
  assert.equal(ctx.replay.replay, null);
  const prior = ctx.run;
  presentation.length = 0;
  onWorkerMessage(ctx, { type: "projectPlay", id: 90 });
  const reply = control.findLast((m) => m.type === "projectPlayed");
  assert.ok(reply?.type === "projectPlayed" && !reply.ok);
  assert.match(reply.reason!, /Leave the replay or history view first/);
  assert.equal(ctx.run, prior);
  ctx.fns.onFlush({ type: "flush", id: 91 });
  assert.equal(presentation.filter((m) => m.type === "autosave").length, 0);
});

for (const op of ["getnum", "room"] as const) {
  for (const held of [false, true]) {
    test(`late Create ${op} answer cannot settle Play's reused serial${held ? " while ownership holds it" : ""}`, (t) => {
      const { ctx, control } = workerHarness(
        gameContainer(
          [
            "if(equaln(v0,0)){new.room(1);}call.v(v0);return;",
            'if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();print("Play moment");}get.num("Play number?",v90);return;',
            op === "room" ? "new.room(3);return;" : 'get.num("Create number?",v91);return;',
          ],
          (c) => c.putResource("picture", 1, Uint8Array.of(0xff)),
        ),
      );
      t.after(() => ctx.fns.stopTimers());
      ctx.boot.authorRooms = true;
      ctx.run.engine!.vars[90] = 42;
      ctx.fns.tickEngine();
      enter(ctx);
      ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
      const old = control.findLast((m) => m.type === "hostRequest");
      assert.ok(old?.type === "hostRequest");
      const generation = ctx.run.generation;
      onWorkerMessage(ctx, { type: "projectPlay", id: 3 });
      onWorkerMessage(ctx, { type: "key", code: 13 });
      ctx.fns.tickEngine();
      const next = control.findLast((m) => m.type === "hostRequest");
      assert.ok(next?.type === "hostRequest" && next !== old);
      assert.equal(next.id, old.id, "tape serials are restored");
      if (held) onWorkerMessage(ctx, { type: "playOwner", active: false, generation: 1 });
      onWorkerMessage(ctx, {
        type: "hostAnswer",
        generation,
        id: old.id,
        response: op === "room" ? "" : "77",
      });
      assert.equal(
        ctx.run.owner.answers.length,
        0,
        "stale answers never enter the ownership queue",
      );
      assert.equal(ctx.run.engine!.vars[90], 42);
      assert.equal(ctx.run.engine!.hostInteractionPending, true);
      onWorkerMessage(ctx, {
        type: "hostAnswer",
        generation: ctx.run.generation,
        id: next.id,
        response: "9",
      });
      if (held) onWorkerMessage(ctx, { type: "playOwner", active: true, generation: 2 });
      assert.equal(ctx.run.engine!.vars[90], 9);
      assert.equal(ctx.run.engine!.hostInteractionPending, false);
    });
  }
}

test("an AI-generated room accepts its new verb in live Play after Create restarts the current room, and replays identically", async (t) => {
  const baseWords: [string, number][] = [
    ["look", 10],
    ["enter", 11],
  ];
  const baseDocs: Record<string, string> = {
    "logic:0": "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
    "logic:1":
      'if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); accept.input(); } if (said("enter")) { new.room(2); } return;',
    "picture:1": "vis 1\nfill 1,1\nend\n",
    words: JSON.stringify(baseWords),
    inventory: "[]",
    world: "{}",
  };
  const compile = (documents: Record<string, string>) => {
    const compiled = compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents,
      profileId: "2.936",
    });
    return {
      files: Object.fromEntries(compiled.files()),
      sources: Object.fromEntries(
        Object.entries(documents)
          .filter(([key]) => key.startsWith("logic:"))
          .map(([key, text]) => [key.slice(6), text]),
      ),
      buildId: compiled.build.identity.buildId,
      revision: compiled.build.identity.revision,
      documents: writeProjectWorkspace(compiled.documents()),
      documentId: projectDocumentId(compiled.documents(), sha256Hex),
    };
  };
  const first = compile(baseDocs);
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
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());
  const send = (message: WorkerInbound) => onWorkerMessage(ctx, message);
  const tick = (polls = 1) => {
    for (let i = 0; i < polls; i++) {
      now += 50;
      ctx.fns.hostTick();
    }
  };
  send({
    type: "boot",
    files: first.files,
    words: baseWords,
    profile: "2.936",
    projectMode: "create",
    progressMode: "play",
    projectDocuments: first.documents,
    authorRooms: true,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  tick(20);
  assert.equal(ctx.run.engine!.vars[0], 1);

  // Open Create, change room 1's arrival so returning to Play restarts it, Update, and return to Play.
  send({ type: "projectCreate", id: 10 });
  const created = control.findLast((m) => m.type === "projectCreated");
  assert.ok(created?.type === "projectCreated" && created.grant);
  const updated = compile({
    ...baseDocs,
    "logic:1": baseDocs["logic:1"]!.replace("accept.input();", "assignn(v81, 2); accept.input();"),
  });
  const lane = ctx.run.projectAdmission!;
  send({
    type: "previewUpdate",
    id: 11,
    runToken: lane.runToken,
    expected: projectAdmissionIdentity(ctx, lane)!,
    candidate: {
      files: updated.files,
      profile: "2.936",
      sources: updated.sources,
      sourceBindings: {},
      buildId: updated.buildId,
      revision: updated.revision,
      origins: [],
      documents: updated.documents,
      documentId: updated.documentId,
    },
  });
  const admitted = control.findLast((m) => m.type === "previewUpdateResult");
  assert.ok(
    admitted?.type === "previewUpdateResult" && admitted.status === "committed",
    JSON.stringify(admitted),
  );
  send({ type: "projectPlay", id: 12 });
  const played = control.findLast((m) => m.type === "projectPlayed");
  assert.ok(played?.type === "projectPlayed" && played.ok && played.restartedRoom === 1);
  tick(10);

  // Enter an AI-generated room 2 that adds a new verb "sparkle".
  send({ type: "input", text: "enter" });
  tick(10);
  const roomReq = control.findLast((m) => m.type === "hostRequest" && m.op === "room");
  assert.ok(roomReq?.type === "hostRequest");
  const roomWords: [string, number][] = [...baseWords, ["sparkle", 12]];
  const room2Logic = assembleLogic(
    'if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); accept.input(); } if (said("sparkle")) { assignn(v80, 77); } return;',
    { dictionary: new Map(roomWords) },
  ).payload;
  const roomResponse = JSON.stringify({
    room: 2,
    words: roomWords,
    resources: [
      { kind: "logic", num: 2, data: Array.from(room2Logic) },
      { kind: "picture", num: 2, data: [0xff] },
    ],
  });
  send({
    type: "hostAnswer",
    generation: roomReq.generation,
    id: roomReq.id,
    response: roomResponse,
  });
  tick(10);
  assert.equal(ctx.run.engine!.vars[0], 2);
  assert.deepEqual(
    ctx.run.engine!.containerFiles.get("WORDS.TOK"),
    buildWordsTok(roomWords.map(([word, id]) => ({ word, id }))),
  );

  // The live game accepts the new verb immediately, and replay reaches the same state.
  send({ type: "input", text: "sparkle" });
  tick(10);
  assert.equal(ctx.run.engine!.vars[80], 77, "live Play recognizes the generated room's new verb");
  send({ type: "flush", id: 13 });
  const replayed = replayHistorySegment(collectSegments(control).at(-1)!);
  assert.deepEqual([replayed.error, replayed.diverged], [null, null]);
  assert.equal(replayed.ctx.run.engine!.vars[80], 77);
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
});

for (const change of [
  "visit",
  "other room",
  "arrival",
  "renumber",
  "Undo",
  "removed",
  "undrawn",
  "edited message",
  "prompt",
  "stopped visit",
]) {
  test(`Project file takes Play and leaves Create alone after ${change}`, (t) => {
    const make = (updated: boolean) => {
      const room = updated && (change === "renumber" || change === "Undo") ? 3 : 1;
      const draw = "load.pic(v0);draw.pic(v0);show.pic();";
      const arrival = change === "undrawn" ? "" : draw;
      const first = `if(isset(f5)){${arrival}v81=${updated && change === "arrival" ? 9 : 1};}
        if(isset(f80)){reset(f80);print("${updated && change === "edited message" ? "After" : "Before"}");}increment(v80);return;`;
      const visit = `if(isset(f5)){${draw}load.sound(0);sound(0,f60);}
        ${updated && change === "other room" ? "v82=2;" : ""}
        ${change === "prompt" ? 'get.num("Visit?",v90);' : change === "stopped visit" ? "new.room(9);" : ""}return;`;
      return gameContainer([MOMENT[0]!, first, visit], (c) => {
        if (room === 3)
          c.putResource("logic", 3, assembleLogic(first, { dictionary: new Map() }).payload);
        if (room === 3 || (updated && change === "removed"))
          c.putResources([{ kind: "logic", num: 1, payload: null }]);
        for (const n of [room, 2]) c.putResource("picture", n, Uint8Array.of(255));
        c.putResource(
          "sound",
          0,
          buildSound([{ notes: [{ duration: 1000, freqDivisor: 226, attenuation: 0 }] }]),
        );
      });
    };
    const first = make(false);
    const { ctx, control, presentation } = workerHarness(first);
    t.after(() => ctx.fns.stopTimers());
    ctx.fns.poll(true);
    if (change === "edited message") {
      ctx.run.engine!.flags[80] = 1;
      ctx.fns.tickEngine();
      assert.equal(ctx.run.engine!.modalKind, "print");
    }
    ctx.run.rng.word = 4567;
    onWorkerMessage(ctx, { type: "pause", paused: true });
    enter(ctx);
    if (change === "renumber" || change === "Undo")
      followRooms(ctx.run.progress, new Map([[1, 3]]), first);
    if (change !== "visit") installProjectRestart(ctx, new Engine(make(true), ctx.host));
    if (change === "Undo") installProjectRestart(ctx, new Engine(make(false), ctx.host));
    ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
    const live = ctx.run.engine!;
    if (change === "stopped visit") assert.ok(ctx.run.cycle.stopped);
    else assert.equal(live.vars[0], 2);
    if (change === "prompt") assert.ok(live.hostInteractionPending);
    ctx.run.input.keyQueue.push(65);
    ctx.run.input.inputBuffer.push("look");
    const state = () =>
      structuredClone([
        live.readState(),
        ctx.run.input,
        ctx.run.rng,
        ctx.run.autosave,
        ctx.run.progress,
        live.hostInteractionPending,
        presentation.length,
      ]);
    const before = state();
    const replay = change === "visit" ? live.captureReplayState() : null;
    if (replay) assert.ok(replay.sound);
    const recover = () => {
      onWorkerMessage(ctx, { type: "historyRecover", id: 3 });
      const result = control.findLast((m) => m.type === "historyRecovery");
      assert.ok(result);
      return result;
    };
    const result = recover();
    assert.equal(ctx.run.engine, live);
    assert.deepEqual(state(), before);
    if (replay) assert.deepEqual(live.captureReplayState(), replay);
    if (change === "removed" || change === "undrawn" || change === "edited message")
      assert.equal(!!result.boot, false);
    if (change === "removed") return;
    onWorkerMessage(ctx, { type: "projectPlay", id: 4 });
    assert.ok(control.findLast((m) => m.type === "projectPlayed")?.ok);
    if (change === "edited message") {
      assert.equal(ctx.run.engine!.modalKind, "print");
      assert.equal(recover().boot, null);
      onWorkerMessage(ctx, { type: "dismissPrint" });
      ctx.fns.tickEngine();
      assert.ok(recover().boot?.image);
    } else if (change !== "undrawn") {
      assert.equal(result.room, change === "renumber" ? 3 : 1);
      assert.equal(result.boot?.rng, 4567);
      assert.equal(result.cycle, ctx.run.cycle.cycleCount);
      assert.equal(ctx.run.engine!.vars[81], change === "arrival" ? 9 : 1);
      assert.ok(result.boot?.image === ctx.fns.historySnapshot()?.image);
    }
  });
}

test("Project file keeps the last save after quit even during a later visit", (t) => {
  const { ctx, control } = workerHarness(
    gameContainer(
      [
        MOMENT[0]!,
        "load.pic(v0);draw.pic(v0);show.pic();quit(1);return;",
        "load.pic(v0);draw.pic(v0);show.pic();return;",
      ],
      (c) => {
        for (const n of [1, 2]) c.putResource("picture", n, Uint8Array.of(255));
      },
    ),
  );
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.poll(true);
  assert.ok(ctx.run.engine!.readLeanState().terminated);
  onWorkerMessage(ctx, { type: "historyRecover", id: 2 });
  enter(ctx);
  ctx.fns.onPlayHere({ type: "playHere", id: 3, room: 2, x: 0, y: 0, launch: {} });
  assert.equal(ctx.run.engine!.vars[0], 2);
  onWorkerMessage(ctx, { type: "historyRecover", id: 4 });
  const repaired = openContainer(ctx.run.engine!.containerFiles);
  repaired.putResource(
    "logic",
    1,
    assembleLogic("load.pic(v0);draw.pic(v0);show.pic();v81=19;return;", { dictionary: new Map() })
      .payload,
  );
  installProjectRestart(ctx, new Engine(repaired, ctx.host));
  onWorkerMessage(ctx, { type: "historyRecover", id: 5 });
  assert.deepEqual(
    control.filter((m) => m.type === "historyRecovery").map((m) => !!m.boot),
    [false, false, false],
    "the repaired room is playable but quit is still the last moment of Play",
  );
  onWorkerMessage(ctx, { type: "projectPlay", id: 6 });
  assert.equal(control.findLast((m) => m.type === "projectPlayed")?.restartedRoom, 1);
  // Before the room has run, Create has to wait for Play to draw it.
  enter(ctx);
  assert.equal(ctx.run.progress.mode, "play");
  ctx.fns.poll(true);
  assert.equal(ctx.run.engine!.vars[81], 19);
  enter(ctx);
  onWorkerMessage(ctx, { type: "projectPlay", id: 7 });
  assert.ok(control.findLast((m) => m.type === "projectPlayed")?.ok);
  assert.equal(ctx.run.engine!.vars[0], 1);
});

test("a missing room built after a host answer stops Play saves and exports on paused return", (t) => {
  const draw = "load.pic(v0);draw.pic(v0);show.pic();";
  const first = gameContainer(
    [MOMENT[0]!, draw + 'get.num("Door?",v80);new.room(2);return;'],
    (c) => c.putResource("picture", 1, Uint8Array.of(255)),
  );
  const { ctx, control, presentation } = workerHarness(first);
  t.after(() => ctx.fns.stopTimers());
  ctx.fns.poll(true);
  const request = control.findLast((m) => m.type === "hostRequest");
  assert.ok(request);
  onWorkerMessage(ctx, {
    type: "hostAnswer",
    generation: request.generation,
    id: request.id,
    response: "7",
  });
  assert.equal(ctx.run.cycle.stopped?.unbuiltRoom, 2);
  onWorkerMessage(ctx, { type: "pause", paused: true });
  enter(ctx);
  const built = openContainer(first.files);
  built.putResource("logic", 2, assembleLogic(draw + "return;", { dictionary: new Map() }).payload);
  built.putResource("picture", 2, Uint8Array.of(255));
  installProjectRestart(ctx, new Engine(built, ctx.host));
  onWorkerMessage(ctx, { type: "historyRecover", id: 2 });
  assert.equal(!!control.findLast((m) => m.type === "historyRecovery")?.boot, false);
  onWorkerMessage(ctx, { type: "projectPlay", id: 3 });
  assert.ok(control.findLast((m) => m.type === "projectPlayed")?.ok);
  assert.equal(ctx.run.cycle.paused, true);
  assert.equal(ctx.run.engine!.vars[80], 7);
  onWorkerMessage(ctx, { type: "flush", id: 4 });
  onWorkerMessage(ctx, { type: "historyRecover", id: 5 });
  assert.equal(presentation.findLast((m) => m.type === "autosave")?.room, 2);
  const result = control.findLast((m) => m.type === "historyRecovery");
  assert.ok(result?.boot?.image);
  assert.equal(result.room, 2);
});
