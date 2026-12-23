/**
 * A project whose LOGIC never returns stays in its author's hands: the worker
 * answers, names the LOGIC, takes the fix and plays on, and its recording
 * replays (docs/fidelity.md, "A pass that never returns").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../../src/container/container.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { HISTORY_FORMAT_VERSION, historySyncDigest } from "../../src/agent/history.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createPlayHere } from "../src/worker/playHere.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { testRevision } from "./identity.ts";
import { collectSegments, replayHistorySegment } from "./worker-ctx.ts";
import type {
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
  WorkerQueryFn,
} from "../src/worker/workerProtocol.ts";

const BOOT = "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;";
const ROOM_START = "if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); } increment(v60);";
const ENDLESS = `${ROOM_START} waiting: if (!isset(f99)) { goto waiting; } return;`;
/** v61 counts the turns, so a replay that pauses elsewhere ends in another state. */
const COUNTED = ENDLESS.replace("waiting:", "waiting: addn(v61, 1);");
const MENDED = `${ROOM_START} return;`;
/** One channel plays a tone of 20 ticks. */
const TONE = new Uint8Array([
  8, 0, 15, 0, 15, 0, 15, 0, 20, 0, 0x23, 0x81, 0x94, 0xff, 0xff, 0xff, 0xff,
]);

async function opened(name: string, room: string, extra: Record<string, string | Uint8Array> = {}) {
  const documents: Record<string, string | Uint8Array> = {
    "logic:0": BOOT,
    "logic:1": room,
    "picture:1": "vis 1\nfill 1,1\nend\n",
    "sound:1": TONE,
    ...extra,
  };
  const container = createContainer();
  container.putResource("sound", 1, TONE);
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(container.files),
    documents,
    profileId: "2.936",
  });
  const control: WorkerControl[] = [];
  const presentation: WorkerPresentation[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => control.push(message),
    presentation: (message) => presentation.push(message),
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
  let acknowledged = 0;
  const send = (message: WorkerInbound) => {
    onWorkerMessage(ctx, message);
    for (; acknowledged < control.length; acknowledged++) {
      const batch = control[acknowledged]!;
      if (batch.type === "historyBatch")
        onWorkerMessage(ctx, { type: "historyAck", epoch: batch.epoch, batch: batch.batch.batch });
    }
  };
  send({
    type: "boot",
    files: Object.fromEntries(compiled.files()),
    words: [],
    profile: "2.936",
    projectMode: "create",
    progressMode: "play",
    autosaveFiles: true,
    projectDocuments: writeProjectWorkspace(documents),
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const booted = control.find((message) => message.type === "booted");
  assert.ok(booted?.type === "booted" && booted.projectAdmission);
  const play = (seconds: number, pollsPerSecond = 60) => {
    ctx.fns.stopTimers();
    for (let poll = 0; poll < seconds * pollsPerSecond; poll++) {
      now += 1000 / pollsPerSecond;
      ctx.fns.hostTick();
    }
  };
  let id = 0;
  /** Sends one request and returns its answer, which the worker posts before it returns. */
  const ask = (type: string, more: object = {}): WorkerControl => {
    const queryId = ++id;
    send({ type, id: queryId, ...more } as WorkerInbound);
    const reply = control.findLast((message) => "id" in message && message.id === queryId);
    assert.ok(reply, `${type} was answered`);
    return reply;
  };
  const session = openProjectSession({
    data: {
      projectId: requireProjectId(name),
      title: "Loop",
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
    },
    lifetime: "initial",
    admission: createMainProjectAdmission({
      ...booted.projectAdmission,
      query: (async (type, more) => ask(type, more)) as WorkerQueryFn,
      current: () => true,
    }),
    publish: () => {},
    write: async (request) => ({
      commitId: request.commitId,
      workspaceId: request.workspaceId,
      candidateHash: "a",
      documents: request.documents,
      saved: {
        ...request.expected!,
        generation: (request.expected?.generation ?? 0) + 1,
        buildId: request.buildId,
      },
    }),
  });
  const update = (key: string, content: string) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), key, [{ key, content }]),
      label: key,
      origin: "logic",
      author: "creator",
    });
  const named = () =>
    presentation.flatMap((message) => (message.type === "repeatingLogic" ? [message.logic] : []));
  const dispose = () => {
    session.dispose();
    ctx.fns.stopTimers();
  };
  return { ctx, control, presentation, send, ask, play, session, update, named, dispose };
}

test("a project saved with an endless loop opens, says so, takes the fix and plays on", async () => {
  const f = await opened("endless", ENDLESS);
  try {
    f.play(4);
    assert.deepEqual(f.named(), [], "a few seconds say nothing yet");
    f.play(2);
    assert.deepEqual(f.named(), [1], "then the page hears once which LOGIC repeats");
    assert.equal((await f.update("logic:1", MENDED)).status, "committed");
    const cycles = f.ctx.run.cycle.cycleCount;
    f.play(2);
    assert.deepEqual(f.named(), [1, null], "the notice ends with the pass");
    assert.ok(f.ctx.run.cycle.cycleCount > cycles + 10, "the game plays on");
    assert.equal(f.ctx.run.engine!.vars[0], 1, "in the same room");
  } finally {
    f.dispose();
  }
});

test("the worker answers everything a creator can ask while a loop never ends", async () => {
  const f = await opened("endless-queries", ENDLESS);
  try {
    f.play(1);
    const report = f.ask("state");
    assert.ok(report.type === "engineState");
    const download = f.ask("exportFiles");
    assert.ok(download.type === "exportFiles");
    assert.ok(download.files?.["LOGDIR"], "Download has the game's files");
    f.ask("previewUpdateStatus", { runToken: f.session.runToken });
    f.ask("flush");
    f.send({ type: "pause", paused: true });
    assert.ok(f.control.some((message) => message.type === "paused" && message.paused));
    f.send({ type: "pause", paused: false });
    f.ask("projectPlay");
    f.play(6);
    const created = f.ask("projectCreate");
    assert.ok(created.type === "projectCreated" && created.grant);
    f.play(1);
    f.ask("projectPlay", { restart: true });
    f.play(1);
    f.ask("historyEnd");
  } finally {
    f.dispose();
  }
});

/** The loop begins on the thirtieth cycle, so v60 tells a game that went on from one that started over. */
const LATE = `${ROOM_START} if (equaln(v60, 30)) { waiting: goto waiting; } return;`;

test("a game stuck in Play opens in Create, and Play goes on where the fix let it go", async () => {
  const f = await opened("endless-play", LATE);
  try {
    f.play(12);
    assert.deepEqual(f.named(), [1]);
    const created = f.ask("projectCreate");
    assert.ok(created.type === "projectCreated");
    assert.ok(created.grant, created.reason);
    f.play(1);
    assert.equal(f.ctx.run.engine!.vars[60], 30, "Create shows the game as it stands");
    assert.equal((await f.update("logic:1", MENDED)).status, "committed");
    f.play(2);
    const played = f.ask("projectPlay");
    assert.ok(played.type === "projectPlayed" && played.ok);
    assert.equal(f.ctx.run.progress.mode, "play");
    assert.ok(f.ctx.run.engine!.vars[60]! >= 30, "the player's progress is kept");
    f.play(2);
    assert.ok(f.ctx.run.engine!.vars[60]! > 40);
  } finally {
    f.dispose();
  }
});

const mended = [{ key: "logic:1", content: MENDED }];
type Opened = Awaited<ReturnType<typeof opened>>;

/** Gets stuck on the thirtieth cycle in Play, waits for the notice and opens Create on it. */
async function stuckInCreate(name: string, room = LATE): Promise<Opened> {
  const f = await opened(name, room, { "logic:2": "return;" });
  Object.assign(f.ctx.fns, createPlayHere(f.ctx));
  f.play(6);
  assert.deepEqual(f.named(), [1]);
  const created = f.ask("projectCreate");
  assert.ok(created.type === "projectCreated" && created.grant);
  return f;
}

/** Room 1 goes on where the player was, not from the game's start. */
function expectPlace(f: Opened): void {
  const played = f.ask("projectPlay");
  assert.ok(played.type === "projectPlayed" && played.ok, "Play opens");
  assert.equal(f.ctx.run.engine!.vars[0], 1);
  assert.ok(f.ctx.run.engine!.vars[60]! >= 30, `v60 is ${f.ctx.run.engine!.vars[60]}`);
  f.play(0.5);
  assert.ok(f.ctx.run.engine!.vars[60]! > 40, "and the game plays on");
}

for (const [label, repair] of [
  ["at once", (f: Opened) => f.update("logic:1", MENDED)],
  ["at once after Update and keep playing", (f: Opened) => f.session.update(mended)],
  ["at once after Update and restart", (f: Opened) => f.session.update(mended, true)],
  [
    "after an Update that restarts the room",
    (f: Opened) => f.session.update(mended, true, { room: 1 }),
  ],
  [
    "after a visit to another room",
    async (f: Opened) => {
      const updated = await f.update("logic:1", MENDED);
      const visited = f.ask("playHere", { room: 2, x: 0, y: 0, visit: "start" });
      assert.ok(visited.type === "playedHere" && visited.ok, "the visit starts");
      assert.equal(visited.returnRoom, 1, "and offers the way back");
      return updated;
    },
  ],
  [
    "after a room launch",
    async (f: Opened) => {
      const updated = await f.update("logic:1", MENDED);
      const launched = f.ask("playHere", { room: 2, x: 0, y: 0, launch: {} });
      assert.ok(launched.type === "playedHere" && launched.ok, "the room starts");
      return updated;
    },
  ],
] as const)
  test(`a repaired game keeps the player's place when Play opens ${label}`, async () => {
    const f = await stuckInCreate(`endless-place-${label.length}`);
    try {
      assert.equal((await repair(f)).status, "committed");
      expectPlace(f);
    } finally {
      f.dispose();
    }
  });

test("a visit out of a stuck game leads back to the player's place", async () => {
  const f = await stuckInCreate("endless-visit");
  try {
    const visited = f.ask("playHere", { room: 2, x: 0, y: 0, visit: "start" });
    assert.ok(visited.type === "playedHere" && visited.ok);
    expectPlace(f);
  } finally {
    f.dispose();
  }
});

test("a game repaired in Play keeps the player's place through Create", async () => {
  const f = await opened("endless-place-play", LATE);
  try {
    f.play(6);
    assert.deepEqual(f.named(), [1]);
    assert.equal((await f.session.update(mended)).status, "committed");
    const created = f.ask("projectCreate");
    assert.ok(created.type === "projectCreated" && created.grant);
    expectPlace(f);
  } finally {
    f.dispose();
  }
});

test("a repaired game whose text screen cannot be kept says it needs a fresh start", async () => {
  const f = await stuckInCreate(
    "endless-text",
    LATE.replace("waiting:", "text.screen(); waiting:"),
  );
  try {
    assert.equal((await f.session.update(mended)).status, "committed");
    const played = f.ask("projectPlay");
    assert.ok(
      played.type === "projectPlayed" && !played.ok,
      "the game does not start over unasked",
    );
    assert.equal(played.reason, "Your game needs a fresh start. Choose Restart.");
    assert.equal(f.ctx.run.progress.mode, "create");
    const restarted = f.ask("projectPlay", { restart: true });
    assert.ok(restarted.type === "projectPlayed" && restarted.ok);
    f.play(0.25);
    assert.ok(f.ctx.run.engine!.vars[60]! < 30);
  } finally {
    f.dispose();
  }
});

test("a repaired game is no longer given up for an earlier moment", async () => {
  const f = await opened("endless-retain", LATE);
  try {
    f.play(6);
    assert.deepEqual(f.named(), [1]);
    assert.equal((await f.update("logic:1", MENDED)).status, "committed");
    const kept = f.ask("historyRetain");
    assert.ok(kept.type === "historyRetained");
    assert.ok(kept.boot !== null || kept.reason !== "stuck", `the reason is ${kept.reason}`);
  } finally {
    f.dispose();
  }
});

/**
 * A healthy room that plays 200 short tones in one pass, each waited for by its flag. v61 counts
 * them and v60 counts the passes. Polled 20 times a second, every poll starts a fresh tone, so
 * the page names the LOGIC long before the last one.
 */
const TUNE = `if (isset(f5)) {
  load.pic(v0); draw.pic(v0); show.pic();
  set(f9); load.sound(2); assignn(v61, 0);
  next: sound(2, f97); tone: if (!isset(f97)) { goto tone; }
  increment(v61); if (lessn(v61, 200)) { goto next; }
} increment(v60); return;`;
const SHORT_TONE = TONE.slice();
SHORT_TONE[8] = 1;
const tuneParts = {
  "sound:2": SHORT_TONE,
  "logic:2": "return;",
  "picture:2": "vis 2\nfill 1,1\nend\n",
};
const heard = (f: Opened) => f.ctx.run.engine!.vars[61]!;
const passes = (f: Opened) => f.ctx.run.engine!.vars[60]!;

/** Opens Create on the tune after the page has named its LOGIC. */
async function tuneInCreate(name: string, room = TUNE): Promise<Opened> {
  const f = await opened(name, room, tuneParts);
  Object.assign(f.ctx.fns, createPlayHere(f.ctx));
  for (let poll = 0; poll < 200 && f.named().length === 0; poll++) f.play(0.05, 20);
  assert.deepEqual(f.named(), [1], "a healthy LOGIC is named");
  assert.ok(heard(f) > 50 && heard(f) < 200, `after ${heard(f)} tones`);
  openCreate(f);
  return f;
}
function openCreate(f: Opened): void {
  const created = f.ask("projectCreate");
  assert.ok(created.type === "projectCreated" && created.grant, "Create opens");
}
function backToPlay(f: Opened): void {
  const played = f.ask("projectPlay");
  assert.ok(played.type === "projectPlayed" && played.ok, "Play opens");
  assert.equal(played.restartedRoom, undefined, "no room starts fresh");
  assert.equal(f.ctx.run.progress.mode, "play");
}
/** Every tone is heard once, and the room goes on. */
function expectTuneEnds(f: Opened, before: number): void {
  assert.ok(heard(f) >= before, `the count goes on from ${before}, not ${heard(f)}`);
  assert.equal(passes(f), 0, "in the same pass");
  f.play(12, 20);
  assert.equal(heard(f), 200);
  assert.ok(passes(f) > 5, "the game returns normally");
}

test("Play goes on with a long tune that Create only looked at", async () => {
  const f = await tuneInCreate("tune");
  try {
    const before = heard(f);
    backToPlay(f);
    expectTuneEnds(f, before);
    assert.deepEqual(f.named(), [1, null]);
  } finally {
    f.dispose();
  }
});

test("Create and Play again and again leave a named game where it is", async () => {
  const f = await tuneInCreate("tune-twice");
  try {
    f.play(0.5, 20);
    const before = heard(f);
    backToPlay(f);
    openCreate(f);
    backToPlay(f);
    expectTuneEnds(f, before);
  } finally {
    f.dispose();
  }
});

test("a tune that ends in Create keeps its end for Play, and what the creator then plays stays in Create", async () => {
  const f = await tuneInCreate("tune-ends");
  try {
    assert.equal((await f.update("logic:2", "set(f150); return;")).status, "committed");
    f.play(12, 20);
    assert.equal(heard(f), 200);
    assert.ok(passes(f) > 5, "the creator plays on");
    const jumped = f.ask("playHere", { room: 2, x: 0, y: 0 });
    assert.ok(jumped.type === "playedHere" && jumped.room === 2);
    f.play(1, 20);
    const played = f.ask("projectPlay");
    assert.ok(played.type === "projectPlayed" && played.ok);
    assert.equal(f.ctx.run.engine!.vars[0], 1, "the player is still in the room with the tune");
    assert.equal(heard(f), 200, "which was heard to its end");
    assert.equal(passes(f), 1, "and nothing after it");
  } finally {
    f.dispose();
  }
});

test("an edit elsewhere leaves the player inside the tune", async () => {
  const f = await tuneInCreate("tune-edit");
  try {
    assert.equal((await f.update("logic:2", "set(f150); return;")).status, "committed");
    assert.equal((await f.update("picture:2", "vis 3\nfill 1,1\nend\n")).status, "committed");
    f.play(0.5, 20);
    const before = heard(f);
    backToPlay(f);
    expectTuneEnds(f, before);
    const jumped = f.ask("playHere", { room: 2, x: 0, y: 0 });
    assert.ok(jumped.type === "playedHere");
    assert.equal(f.ctx.run.engine!.flags[150], 1, "and the edit is in the game");
  } finally {
    f.dispose();
  }
});

test("an edit to the tune's own room starts the room again with the player's variables", async () => {
  const f = await tuneInCreate("tune-own-edit", TUNE.replace("set(f9);", "set(f9); addn(v62, 7);"));
  try {
    assert.equal((await f.update("logic:1", TUNE.replace("200", "20"))).status, "committed");
    f.play(3, 20);
    assert.ok(passes(f) > 5, "the creator plays on");
    const played = f.ask("projectPlay");
    assert.ok(played.type === "projectPlayed" && played.ok);
    assert.equal(played.restartedRoom, 1);
    assert.equal(f.ctx.run.engine!.vars[62], 7, "from the moment Create opened");
    assert.equal(passes(f), 0, "without what the creator played");
    f.play(3, 20);
    assert.equal(heard(f), 20);
  } finally {
    f.dispose();
  }
});

test("a visit to another room leads back to the moment Create opened", async () => {
  const f = await tuneInCreate("tune-visit");
  try {
    const before = heard(f);
    const visited = f.ask("playHere", { room: 2, x: 0, y: 0, visit: "start" });
    assert.ok(visited.type === "playedHere" && visited.ok);
    f.play(1, 20);
    backToPlay(f);
    assert.equal(f.ctx.run.engine!.vars[0], 1);
    assert.equal(heard(f), before);
  } finally {
    f.dispose();
  }
});

test("a save dialog the game opens in Create stays with Create's own saves", async () => {
  const f = await tuneInCreate(
    "tune-save",
    TUNE.replace("} increment", "save.game(); } increment"),
  );
  try {
    const before = heard(f);
    for (let poll = 0; poll < 200 && !f.ctx.run.engine!.hostInteraction; poll++) f.play(0.05, 20);
    assert.equal(f.ctx.run.engine!.hostInteraction?.kind, "saveDialog");
    backToPlay(f);
    assert.equal(f.ctx.run.engine!.hostInteraction, null);
    assert.equal(heard(f), before);
    const lists = () =>
      f.control.filter((message) => message.type === "hostRequest" && message.op === "saveList");
    assert.equal(lists().length, 0);
    f.play(12, 20);
    assert.equal(lists().length, 1, "the player's own saves are asked for in Play");
  } finally {
    f.dispose();
  }
});

test("back in Play without a fix the game stands where it was, and its LOGIC is still named", async () => {
  const f = await stuckInCreate("endless-unfixed");
  try {
    f.play(1);
    backToPlay(f);
    f.play(6);
    assert.equal(f.ctx.run.engine!.vars[0], 1);
    assert.equal(passes(f), 30);
    assert.deepEqual(f.named(), [1], "the notice never left");
    const restarted = f.ask("projectCreate");
    assert.ok(restarted.type === "projectCreated" && restarted.grant);
    assert.equal((await f.update("logic:1", MENDED)).status, "committed");
    expectPlace(f);
  } finally {
    f.dispose();
  }
});

for (const [label, open] of [
  ["a text screen", 'text.screen(); display(1, 1, "Wait");'],
  ["a window left up", 'set(f15); print("Wait");'],
] as const)
  test(`back in Play without a fix ${label} is still there`, async () => {
    const f = await stuckInCreate(
      `endless-surface-${label.length}`,
      LATE.replace("waiting:", `${open} waiting:`),
    );
    try {
      f.play(1);
      backToPlay(f);
      assert.equal(passes(f), 30);
      const rows = Array.from({ length: 25 }, (_, row) => f.ctx.run.engine!.textRow(row));
      assert.match(rows.join("\n"), /Wait/);
    } finally {
      f.dispose();
    }
  });

/** The stored timeline of this session, opened at one tick of its first part. */
function view(f: Opened, viewed: number, damage = false) {
  const segments = structuredClone(collectSegments(f.control));
  if (damage) segments[0]!.sync[1]!.state = "damaged";
  const boot = segments[0]!.boot;
  const report = f.ask("historyViewStart", {
    recording: {
      version: HISTORY_FORMAT_VERSION,
      identity: { project: requireProjectId("endless-view"), revision: testRevision("view") },
      profile: "2.936",
      resourceSet: boot.resourceSet,
      startedAt: 0,
      segments,
    },
    segment: 0,
    tick: viewed,
  });
  assert.ok(report.type === "historyView");
  const { canResume, generation, segment, tick, seq } = report;
  return { canResume, take: () => f.ask("historyViewTake", { generation, segment, tick, seq }) };
}

test("a stuck game resumes from an earlier moment, and its timeline stays", async () => {
  const f = await opened("endless-rewind", LATE);
  try {
    f.play(12);
    f.ask("flush");
    const kept = f.ask("historyRetain");
    assert.ok(kept.type === "historyRetained" && kept.boot === null);
    assert.equal(kept.reason, "stuck");
    const moment = view(f, 20);
    assert.ok(moment.canResume, "before the loop");
    const taken = moment.take();
    assert.ok(taken.type === "historyTaken" && taken.ok);
    f.send({ type: "pause", paused: false });
    assert.ok(f.ctx.run.engine!.vars[60]! < 30);
    f.play(0.1);
    assert.deepEqual(f.named(), [1, null], "the notice ends with the stuck game");
    f.ask("flush");
    const segments = collectSegments(f.control);
    assert.equal(segments.length, 2, "the session up to the loop stays beside the new one");
    assert.ok(segments[0]!.end!.tick > 5 * 60, "as far as the game was stuck");
    assert.ok(view(f, 25).canResume, "and its moments still resume");
  } finally {
    f.dispose();
  }
});

for (const failure of ["a damaged recording", "a moment that cannot be installed"]) {
  test(`${failure} leaves the stuck game, its notice and its fix`, async () => {
    const f = await opened("endless-refused", LATE);
    try {
      f.play(12);
      f.ask("flush");
      const run = f.ctx.run;
      const moment = view(f, 25, failure === "a damaged recording");
      const install = f.ctx.projectLoader.prepareReplacement!;
      if (failure !== "a damaged recording")
        f.ctx.projectLoader.prepareReplacement = () => {
          throw new Error("The moment cannot be installed.");
        };
      const taken = moment.take();
      assert.ok(taken.type === "historyTaken" && !taken.ok && taken.message);
      assert.equal(f.ctx.run, run, "the stuck game is still the live one");
      f.ctx.projectLoader.prepareReplacement = install;
      f.send({ type: "historyViewEnd" });
      f.play(1);
      assert.equal(f.ctx.run.engine!.repeatingLogic, 1);
      assert.deepEqual(f.named(), [1], "the notice never left");
      assert.equal((await f.update("logic:1", MENDED)).status, "committed");
      f.play(1);
      assert.ok(f.ctx.run.engine!.vars[60]! > 30);
    } finally {
      f.dispose();
    }
  });
}

test("a wait that ends keeps its own refusal", async () => {
  const waits = {
    clock: "assignn(v11, 0); waiting: if (lessn(v11, 30)) { goto waiting; } return;",
    sound: "load.sound(1); sound(1, f97); waiting: if (!isset(f97)) { goto waiting; } return;",
  };
  for (const [name, wait] of Object.entries(waits)) {
    const f = await opened(`wait-${name}`, `${ROOM_START} ${wait}`);
    try {
      f.play(0.1);
      const kept = f.ask("historyRetain");
      assert.ok(kept.type === "historyRetained" && kept.boot === null, name);
      assert.equal(kept.reason, "busy", name);
    } finally {
      f.dispose();
    }
  }
});

test("Update and restart leaves an endless loop behind", async () => {
  const f = await opened("endless-restart", ENDLESS, {
    inventory: '[{"name":"key","startingRoom":1},{"name":"coin","startingRoom":2}]',
  });
  try {
    f.play(6);
    const outcome = await f.session.submit({
      proposal: f.session.model.propose(f.session.model.capture(), "both", [
        { key: "logic:1", content: MENDED },
        { key: "inventory", content: '[{"name":"key","startingRoom":1}]' },
      ]),
      label: "both",
      origin: "logic",
      author: "creator",
    });
    assert.equal(outcome.status, "restartRequired");
    assert.equal((await f.session.restartWithChanges())?.status, "committed");
    f.play(1);
    assert.deepEqual(f.named(), [1, null]);
    assert.ok(f.ctx.run.engine!.vars[60]! > 5, "the room runs cycle after cycle");
  } finally {
    f.dispose();
  }
});

test("with the debugger attached the loop is named, takes the fix and keeps the debugger", async () => {
  const f = await opened("endless-debugger", ENDLESS);
  try {
    f.send({ type: "debugAttach", id: 900, sources: { "0": BOOT, "1": ENDLESS } });
    await f.ctx.debuggerLoader.loading;
    assert.ok(f.control.some((message) => message.type === "debugAttached"));
    f.play(7);
    assert.equal(f.ctx.run.engine!.executionControlActive, true);
    assert.deepEqual(f.named(), [1]);
    assert.equal((await f.update("logic:1", MENDED)).status, "committed");
    f.play(1);
    assert.deepEqual(f.named(), [1, null]);
    assert.ok(f.ctx.run.engine!.vars[60]! > 5, "the room runs cycle after cycle");
    assert.equal(f.ctx.run.engine!.executionControlActive, true, "breakpoints still work");
  } finally {
    f.dispose();
  }
});

test("a pause and a second endless Update both start the five seconds again", async () => {
  const f = await opened("endless-paused", ENDLESS);
  try {
    f.play(4);
    f.send({ type: "pause", paused: true });
    f.play(10);
    assert.deepEqual(f.named(), [], "a paused game is not reported");
    f.send({ type: "pause", paused: false });
    f.play(6);
    assert.deepEqual(f.named(), [1]);
    await f.update("logic:1", `${ENDLESS} // still wrong`);
    f.play(1);
    await f.update("logic:1", ENDLESS.replace("f99", "f98"));
    f.play(1);
    assert.deepEqual(f.named(), [1, null], "the changed LOGIC gets its own chance");
    f.play(6);
    assert.deepEqual(f.named(), [1, null, 1]);
  } finally {
    f.dispose();
  }
});

test("waiting for sound after sound inside one pass plays them all and says nothing", async () => {
  const song = Array.from(
    { length: 20 },
    (_, note) => `sound(1, f97); w${note}: if (!isset(f97)) { goto w${note}; }`,
  ).join("\n");
  const f = await opened(
    "sound-wait",
    `if (isset(f5)) { set(f9); load.sound(1); ${song} set(f98); } increment(v60); return;`,
  );
  try {
    f.play(5);
    assert.equal(f.ctx.run.engine!.flags[98], 0, "the song lasts longer than the report waits");
    f.play(5);
    assert.equal(f.ctx.run.engine!.flags[98], 1, "every sound was heard to its end");
    assert.deepEqual(f.named(), []);
    assert.ok(f.ctx.run.engine!.vars[60]! > 5, "and the game goes on");
  } finally {
    f.dispose();
  }
});

test("a loop that starts its sound over and over is reported", async () => {
  const f = await opened(
    "sound-restarts",
    "if (isset(f5)) { set(f9); load.sound(1); } again: sound(1, f97); goto again; return;",
  );
  try {
    f.play(6);
    assert.deepEqual(f.named(), [1]);
  } finally {
    f.dispose();
  }
});

test("a pass may replace the music and its own sounds, and then wait for a long one", async () => {
  const long = TONE.slice();
  long.set([400 & 255, 400 >> 8], 8);
  const f = await opened(
    "sound-replaced",
    `if (isset(f5)) { set(f9); load.sound(1); load.sound(2); sound(2, f96); }
     increment(v60);
     if (v60 == 5) { sound(1, f97); sound(1, f97); sound(1, f97); sound(2, f98); waiting: if (!isset(f98)) { goto waiting; } }
     return;`,
    { "sound:2": long },
  );
  try {
    f.play(6);
    assert.equal(f.ctx.run.engine!.repeatingLogic, 1, "the sound is longer than the report waits");
    f.play(2);
    assert.ok(f.ctx.run.engine!.vars[60]! > 5, "the game goes on");
    assert.deepEqual(f.named(), []);
  } finally {
    f.dispose();
  }
});

/** Every stored part of the session replays to the state the player left. */
function expectReplays(f: Opened): void {
  f.ask("historyEnd");
  const live = historySyncDigest(f.ctx.run.engine!);
  const segments = collectSegments(f.control);
  let anchors = 0;
  for (const segment of segments) {
    const replayed = replayHistorySegment(segment);
    assert.equal(replayed.error, null);
    assert.equal(replayed.diverged, null);
    assert.equal(replayed.applied, segment.events.length);
    if (segment === segments.at(-1))
      assert.equal(historySyncDigest(replayed.ctx.run.engine!), live);
    for (const [index] of segment.anchors.entries()) {
      anchors++;
      const seeked = replayHistorySegment(segment, { anchor: index });
      assert.equal(seeked.error, null);
      assert.equal(seeked.diverged, null, "from every point a rewind can start at");
    }
  }
  assert.ok(anchors > 0);
}

for (const [label, mend] of [
  ["an Agent edit", (f: Opened) => f.update("logic:1", MENDED)],
  ["Update and keep playing", (f: Opened) => f.session.update(mended)],
  ["Update and restart", (f: Opened) => f.session.update(mended, true)],
] as const)
  test(`a recording with an endless loop and its fix replays the same: ${label}`, async () => {
    const f = await opened(`endless-recorded-${label.length}`, COUNTED);
    try {
      f.play(1);
      f.send({ type: "key", code: 65 });
      f.send({ type: "input", text: "look" });
      f.play(1);
      assert.equal((await mend(f)).status, "committed");
      f.play(1);
      f.send({ type: "input", text: "look" });
      f.play(1);
      assert.equal(f.ctx.run.engine!.repeatingLogic, null, "the game plays on");
      expectReplays(f);
    } finally {
      f.dispose();
    }
  });

test("the timeline and the saved progress go on through a look in Create", async () => {
  const f = await tuneInCreate("tune-recorded");
  try {
    f.play(0.5, 20);
    const saves = () => f.presentation.filter((message) => message.type === "autosave");
    const before = saves().length;
    backToPlay(f);
    f.play(12, 20);
    assert.ok(passes(f) > 5);
    const saved = saves().slice(before);
    assert.ok(saved.length > 0, "progress is saved again once the tune ends");
    expectReplays(f);
    assert.equal(collectSegments(f.control).length, 1, "as one session");
  } finally {
    f.dispose();
  }
});
