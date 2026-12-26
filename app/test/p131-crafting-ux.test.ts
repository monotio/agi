import assert from "node:assert/strict";
import { test } from "node:test";
import { createContainer } from "../../src/container/container.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../../src/authoring/projectDocuments.ts";
import { diffProjectDocuments } from "../../src/authoring/projectContent.ts";
import { prepareProjectRenumber } from "../../src/authoring/projectRenumber.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { prepareGuidedPlaceEgo, type GuidedContext } from "../../src/authoring/guidedProject.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type { Engine } from "../../src/runtime/engine.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { buildSound } from "../../src/sound/build.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { createPlayHere } from "../src/worker/playHere.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { historySyncDigest } from "../../src/agent/history.ts";
import { collectSegments, replayHistorySegment } from "./worker-ctx.ts";
import type {
  BootMessage,
  WorkerControl,
  WorkerInbound,
  WorkerQueryFn,
} from "../src/worker/workerProtocol.ts";

const PROFILE = PROFILES["2.936"]!;
const VIEW_1 = JSON.stringify({
  loops: [
    {
      cels: [
        {
          width: 4,
          height: 8,
          transparentColor: 0,
          pixels: Array.from({ length: 32 }, () => 1),
        },
      ],
    },
  ],
});
const ROOM_ENTRY = (viewLine = "") => `if (isset(f5)) {
  assignn(v50, 0);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  ${viewLine}
  accept.input();
}
return;`;

async function renumberFixture(
  name: string,
  logic1: string,
  bootExtra: Partial<BootMessage> = {},
  logic0 = "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
  extraDocuments: Record<string, string | Uint8Array> = {},
) {
  const documents: Record<string, string | Uint8Array> = {
    "logic:0": logic0,
    "logic:1": logic1,
    "picture:0": "vis 1\nfill 1,1\nend\n",
    "view:1": VIEW_1,
    inventory: "[]",
    words: "[]",
    ...extraDocuments,
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const messages: WorkerControl[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => {
      messages.push(message);
      if (message.type === "historyBatch")
        onWorkerMessage(ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
    },
    presentation() {},
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
  Object.assign(ctx.fns, createPlayHere(ctx));
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(compiled.files()),
    words: [],
    profile: "2.936",
    projectMode: "create",
    progressMode: "play",
    autosaveFiles: true,
    projectDocuments: writeProjectWorkspace(documents),
    ...bootExtra,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const tick = () => {
    now += 100;
    ctx.fns.hostTick();
  };
  for (let index = 0; index < 8; index++) tick();
  const boot = messages.find((message) => message.type === "booted");
  assert.ok(boot?.type === "booted" && boot.projectAdmission);
  let id = 0;
  const query = (async (type: string, extra: Record<string, unknown>) => {
    const queryId = ++id;
    onWorkerMessage(ctx, { type, id: queryId, ...extra } as WorkerInbound);
    const reply = messages.findLast((message) => "id" in message && message.id === queryId);
    assert.ok(reply, JSON.stringify(messages.filter((message) => message.type === "error")));
    return reply;
  }) as WorkerQueryFn;
  const admission = createMainProjectAdmission({
    ...boot.projectAdmission,
    query,
    current: () => true,
  });
  let retry = () => {};
  const session = openProjectSession({
    boundary: () => new Promise((resolve) => (retry = resolve)),
    data: {
      projectId: requireProjectId(name),
      title: "Renumber",
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
    },
    lifetime: "initial",
    admission,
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
  const ask = (type: "projectCreate" | "projectPlay") => {
    onWorkerMessage(ctx, { type, id: ++id });
    return messages.findLast((message) => "id" in message && message.id === id)!;
  };
  /** Create runs the moment that Play stands at, or leaves it for a room. */
  const runs = (from: Pick<WorkerInbound & { type: "playHere" }, "launch" | "visit">, room = 1) => {
    onWorkerMessage(ctx, { type: "playHere", id: ++id, room, x: 0, y: 0, ...from });
    ctx.fns.stopTimers();
    const reply = messages.findLast((message) => message.type === "playedHere");
    assert.ok(reply?.type === "playedHere" && reply.ok, JSON.stringify(reply));
    tick();
    return reply.returnRoom;
  };
  return { ctx, session, messages, tick, ask, runs, retry: () => retry() };
}

/** Change number as its window sends it; says whether the room started again. */
async function renumber(
  { ctx, session }: Awaited<ReturnType<typeof renumberFixture>>,
  key: string,
  number: number,
  expected = "committed",
  waiting: { key: string; content: null }[] = [],
): Promise<boolean> {
  const plan = prepareProjectRenumber({
    documents: session.workingSnapshot().documents(),
    key,
    number,
    profile: PROFILE,
  });
  assert.ok(plan.ok);
  const changes = diffProjectDocuments(session.model.capture().documents(), plan.documents);
  const result = await session.update([...changes, ...waiting], false, undefined, { key, number });
  ctx.fns.stopTimers();
  assert.equal(result.status, expected, JSON.stringify(result));
  assert.equal(session.model.capture().read(key), undefined, "the project has the new number");
  return "restarted" in result && !!result.restarted;
}
const SOUND_1 = {
  "sound:1": buildSound([{ notes: [{ duration: 6000, freqDivisor: 226, attenuation: 0 }] }]),
};
const DRAW_HERO =
  "animate.obj(o0); load.view(1); set.view(o0, 1); position(o0, 80, 140); draw(o0); player.control();";
const ITEMS = '[{"name":"key","startingRoom":1},{"name":"coin","startingRoom":2}]';
const itemRooms = (engine: { readState(): { inventory: readonly { room: number }[] } }) =>
  engine.readState().inventory.map(({ room }) => room);

test("a new number for a part that the room does not use leaves the running game as it is", async () => {
  const fixture = await renumberFixture(
    "number-unused",
    ROOM_ENTRY(),
    {},
    "increment(v120); if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
    { "logic:2": ROOM_ENTRY(), inventory: ITEMS },
  );
  const { ctx, session, messages } = fixture;
  try {
    const engine = ctx.run.engine!;
    const cycles = engine.vars[120];
    assert.equal(await renumber(fixture, "view:1", 9), false);
    assert.equal(await renumber(fixture, "logic:2", 7), false);
    assert.equal(ctx.run.engine, engine);
    assert.deepEqual([engine.vars[0], engine.vars[120]], [1, cycles]);
    assert.deepEqual(itemRooms(engine), [1, 7], "what lies in the room stays in it");
    await session.undo();
    assert.equal(ctx.run.engine, engine);
    assert.deepEqual(itemRooms(engine), [1, 2]);
    await session.redo();
    fixture.tick();
    ctx.fns.historyFlush();
    const played = replayHistorySegment(collectSegments(messages).at(-1)!);
    assert.deepEqual([played.error, played.diverged], [null, null]);
    assert.deepEqual(itemRooms(played.ctx.run.engine!), [1, 7]);
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

const IN_USE = [
  ["VIEW", 1, 0, DRAW_HERO, {}],
  ["PICTURE", 0, 1, "", {}],
  ["SOUND", 1, 0, "set(f9); load.sound(1); sound(1, f60);", SOUND_1],
] as const;
const partInUse = (engine: Engine, kind: (typeof IN_USE)[number][0]) =>
  kind === "SOUND"
    ? engine.captureReplayState(true).sound?.num
    : engine.roomResources()[kind === "VIEW" ? "view" : "picture"][0];

for (const [kind, from, to, enter, documents] of IN_USE)
  test(`a new number for a ${kind} in use starts the room again with it and keeps the game's state`, async () => {
    const fixture = await renumberFixture(
      `number-used-${kind.toLowerCase()}`,
      ROOM_ENTRY(enter),
      {},
      undefined,
      documents,
    );
    const { ctx, session } = fixture;
    const used = () => partInUse(ctx.run.engine!, kind);
    try {
      assert.equal(used(), from);
      ctx.run.engine!.vars[120] = 5;
      assert.equal(await renumber(fixture, `${kind.toLowerCase()}:${from}`, to), true);
      fixture.tick();
      assert.equal(used(), to);
      assert.equal(session.pendingRestart, null);
      await session.undo();
      ctx.fns.stopTimers();
      fixture.tick();
      assert.equal(used(), from);
      assert.deepEqual([ctx.run.engine!.vars[0], ctx.run.engine!.vars[120]], [1, 5]);
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });

for (const [kind, from, to, enter, documents] of IN_USE)
  test(`From my game, Back and Play start the room again when its ${kind} got a new number`, async () => {
    const fixture = await renumberFixture(
      `number-back-${kind.toLowerCase()}`,
      ROOM_ENTRY(enter),
      {},
      undefined,
      { "logic:2": ROOM_ENTRY(), ...documents },
    );
    const { ctx, session, ask, runs } = fixture;
    const stands = () => {
      const { vars } = ctx.run.engine!;
      return [vars[0], vars[120], partInUse(ctx.run.engine!, kind)];
    };
    try {
      ctx.run.engine!.vars[120] = 5;
      assert.ok(ask("projectCreate").type === "projectCreated");
      ctx.run.engine!.vars[120] = 6;
      await renumber(fixture, `${kind.toLowerCase()}:${from}`, to);
      runs({ launch: { fromMyGame: true } });
      assert.deepEqual(stands(), [1, 5, to]);
      runs({ visit: "start" }, 2);
      assert.deepEqual(stands().slice(0, 2), [2, 5]);
      runs({ visit: "back" });
      assert.deepEqual(stands(), [1, 5, to]);
      const played = ask("projectPlay");
      ctx.fns.stopTimers();
      assert.ok(played.type === "projectPlayed" && played.ok, JSON.stringify(played));
      fixture.tick();
      assert.deepEqual(stands(), [1, 5, to]);
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });

test("From my game and Back start the room again when a VIEW it loaded later got a new number", async () => {
  const room = ROOM_ENTRY().replace("return;", "if (isset(f121)) { load.view(1); } return;");
  const fixture = await renumberFixture("number-later", room, {}, undefined, {
    "logic:2": ROOM_ENTRY(),
  });
  const { ctx, session, tick, ask, runs } = fixture;
  try {
    ctx.run.engine!.flags[121] = 1;
    ctx.run.engine!.vars[120] = 5;
    tick();
    assert.ok(ask("projectCreate").type === "projectCreated");
    await renumber(fixture, "view:1", 9);
    for (const [from, at, stands] of [
      [{ launch: { fromMyGame: true } }, 1, 1],
      [{ visit: "start" }, 2, 2],
      [{ visit: "back" }, 1, 1],
    ] as const) {
      runs(from, at);
      assert.deepEqual([ctx.run.engine!.vars[0], ctx.run.engine!.vars[120]], [stands, 5]);
    }
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

test("Create visits another room while a mistake keeps the game's own from starting", async () => {
  const room = (line: string) =>
    ROOM_ENTRY(line).replace("return;", "set.scan.start(); increment(v121); return;");
  const fixture = await renumberFixture("visit-broken", room(""), {}, undefined, {
    "logic:2": ROOM_ENTRY(),
  });
  const { ctx, session, ask, runs } = fixture;
  try {
    // Only the running game knows that this picture is missing.
    ctx.run.engine!.vars[122] = 77;
    assert.ok(ask("projectCreate").type === "projectCreated");
    const edit = [{ key: "logic:1", content: room("load.pic(v122);") }];
    assert.equal((await session.update(edit, false)).status, "committed");
    runs({ visit: "start" }, 2);
    assert.equal(ctx.run.engine!.vars[0], 2);
    const played = ask("projectPlay");
    assert.ok(played.type === "projectPlayed" && !played.ok, "Play says so and stays in Create");
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

test("Play's moment is in the room's first number again after History brings that back", async () => {
  const fixture = await renumberFixture("number-restored", ROOM_ENTRY(), {}, undefined, {
    inventory: ITEMS,
  });
  const { ctx, session, ask, runs } = fixture;
  const { history } = session;
  const add = async (room: number) => {
    const added = [{ key: `logic:${room}`, content: "return;" }];
    assert.equal((await session.update(added, false)).status, "committed");
    ctx.fns.stopTimers();
  };
  const back = () => [
    runs({ visit: "back" }),
    ctx.run.engine!.vars[0],
    itemRooms(ctx.run.engine!)[0],
  ];
  try {
    assert.ok(ask("projectCreate").type === "projectCreated");
    const first = history.capture().cursor!;
    await renumber(fixture, "logic:1", 9);
    assert.deepEqual(back(), [9, 9, 9]);
    await add(2);
    const step = async (taken: Promise<unknown>) => {
      await taken;
      if (session.pendingRestart) await session.restartWithChanges();
      ctx.fns.stopTimers();
    };
    await step(session.restore(first));
    assert.deepEqual(back(), [1, 1, 1]);
    await step(session.undo());
    assert.deepEqual(back(), [9, 9, 9], "the number is not forgotten");
    await step(session.redo());
    await renumber(fixture, "logic:1", 5);
    await add(9);
    assert.deepEqual(back(), [5, 5, 5], "a later number counts, not the one that was taken back");
    const played = ask("projectPlay");
    ctx.fns.stopTimers();
    assert.ok(played.type === "projectPlayed" && played.ok, JSON.stringify(played));
    assert.equal(ctx.run.engine!.vars[0], 5);
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

// 255 is a room's highest number, and as an item's room it means that the player carries it.
for (const stands of [1, 255])
  test(`the player keeps what they carry when room 255 gets another number${stands === 255 ? " under the hero" : ""}`, async () => {
    const fixture = await renumberFixture(
      `number-carried-${stands}`,
      ROOM_ENTRY(),
      {},
      `if (equaln(v0, 0)) { new.room(${stands}); } call.v(v0); return;`,
      {
        "logic:255": ROOM_ENTRY(),
        inventory:
          '[{"name":"key","startingRoom":255},{"name":"coin","startingRoom":2},{"name":"map","startingRoom":1}]',
      },
    );
    const { ctx, session, messages, ask } = fixture;
    const now = () => [ctx.run.engine!.vars[0], ...itemRooms(ctx.run.engine!)];
    try {
      assert.deepEqual(now(), [stands, 255, 2, 1]);
      assert.ok(ask("projectCreate").type === "projectCreated");
      await renumber(fixture, "logic:255", 7);
      const room = stands === 255 ? 7 : 1;
      assert.deepEqual(now(), [room, 255, 2, 1]);
      ctx.fns.historyFlush();
      const played = replayHistorySegment(collectSegments(messages).at(-1)!);
      assert.deepEqual([played.error, played.diverged], [null, null]);
      const back = ask("projectPlay");
      assert.ok(back.type === "projectPlayed" && back.ok, JSON.stringify(back));
      ctx.fns.stopTimers();
      assert.deepEqual(now(), [room, 255, 2, 1], "also back in Play");
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });

for (const waiting of ["", 'print("Hello");'])
  test(`a new number for the room the hero stands in starts that room again under it${waiting ? ", also while a message waits" : ""}`, async () => {
    const fixture = await renumberFixture(
      `number-room-${waiting.length}`,
      `${ROOM_ENTRY().replace("return;", "")}if (isset(f121)) { reset(f121); ${waiting} } return;`,
      {},
      undefined,
      { "logic:2": ROOM_ENTRY(), inventory: ITEMS },
    );
    const { ctx, session, messages, ask } = fixture;
    const stands = () => {
      const engine = ctx.run.engine!;
      return [engine.vars[0], engine.vars[120], ...itemRooms(engine)];
    };
    try {
      assert.ok(ask("projectCreate").type === "projectCreated");
      ctx.run.engine!.vars[120] = 5;
      ctx.run.engine!.flags[121] = 1;
      fixture.tick();
      assert.equal(ctx.run.engine!.modalKind, waiting ? "print" : null);
      // A deletion that waits for Update goes in with it.
      const deletion = [{ key: "view:1", content: null }];
      assert.equal(await renumber(fixture, "logic:1", 7, "committed", deletion), true);
      fixture.tick();
      assert.deepEqual(stands(), [7, 5, 7, 2], "the state and what lies there stay");
      assert.equal(ctx.run.engine!.modalKind, null, "the old pass does not run on");
      assert.deepEqual(ctx.run.engine!.roomResources().picture, [0]);
      ctx.fns.historyFlush();
      const played = replayHistorySegment(collectSegments(messages).at(-1)!);
      assert.deepEqual([played.error, played.diverged], [null, null]);
      assert.equal(historySyncDigest(played.ctx.run.engine!), historySyncDigest(ctx.run.engine!));
      await session.undo();
      ctx.fns.stopTimers();
      fixture.tick();
      assert.deepEqual(stands(), [1, 5, 1, 2]);
      await session.redo();
      ctx.fns.stopTimers();
      const back = ask("projectPlay");
      assert.ok(back.type === "projectPlayed" && back.ok, JSON.stringify(back));
      ctx.fns.stopTimers();
      fixture.tick();
      assert.deepEqual(stands(), [7, 0, 7, 2], "Play returns to its own moment, in that room");
    } finally {
      session.dispose();
      ctx.fns.stopTimers();
    }
  });

test("a new number waits for the answer to the game's question", async () => {
  const fixture = await renumberFixture(
    "number-question",
    `${ROOM_ENTRY().replace("return;", "")}if (isset(f121)) { reset(f121); get.num("How many?", v122); } return;`,
  );
  const { ctx, session, messages } = fixture;
  try {
    ctx.run.engine!.flags[121] = 1;
    fixture.tick();
    const question = messages.findLast((message) => message.type === "hostRequest");
    assert.ok(question?.type === "hostRequest");
    assert.equal(await renumber(fixture, "logic:1", 7), false);
    assert.ok(session.capture().pendingAdmission);
    assert.equal(ctx.run.engine!.vars[0], 1);
    onWorkerMessage(ctx, {
      type: "hostAnswer",
      generation: question.generation,
      id: question.id,
      response: "3",
    });
    fixture.tick();
    const landed = new Promise<void>((done) =>
      session.subscribe(() => {
        if (!session.capture().pendingAdmission) done();
      }),
    );
    fixture.retry();
    await landed;
    ctx.fns.stopTimers();
    fixture.tick();
    assert.deepEqual([ctx.run.engine!.vars[0], ctx.run.engine!.vars[122]], [7, 3]);
  } finally {
    session.dispose();
    ctx.fns.stopTimers();
  }
});

test("a new number for a part of a room without LOGIC is in the project, and the game offers its restart", async () => {
  const fixture = await renumberFixture(
    "number-logic-0-alone",
    "return;",
    {},
    `if (!isset(f121)) { set(f121); assignn(v0, 2); ${DRAW_HERO} } return;`,
  );
  try {
    assert.equal(await renumber(fixture, "view:1", 9, "restartRequired"), false);
    assert.equal(fixture.session.pendingRestart?.action, "restart");
    assert.equal(fixture.ctx.run.engine!.vars[0], 2);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

function guidedWorkspace(roomSource: string): GuidedContext {
  const project = createStarterProject("starter");
  const files = Object.fromEntries(project.files());
  const sources: Record<string, string> = {};
  for (const [num, source] of project.sources.logics) sources[`logic:${num}`] = source;
  for (const [num, source] of project.sources.pictures) sources[`picture:${num}`] = source;
  const read = readProjectDocuments({
    files,
    profileId: project.profileId,
    sources,
    bindings: project.bindings,
  });
  assert.deepEqual(read.diagnostics, []);
  const documents = { ...read.documents, "logic:1": roomSource };
  const compiled = compileProjectDocuments({
    files,
    documents,
    profileId: project.profileId,
  });
  return {
    documents: compiled.documents(),
    files: Object.fromEntries(compiled.files()),
    built: compiled.documents(),
    profileId: project.profileId,
  };
}

const STRAY_LOAD_ROOM = `if (isset(new_room)) {
  assignn(v50, clearing_pic);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  set.horizon(74);
  load.view(hero_view);
  accept.input();
}
return;`;

test("Place hero installs when a stray load.view is already in the room start", () => {
  const outcome = prepareGuidedPlaceEgo(guidedWorkspace(STRAY_LOAD_ROOM), {
    room: 1,
    view: 0,
    x: 80,
    y: 140,
  });
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.message);
  const logic = outcome.changes.find((change) => change.key === "logic:1")?.content;
  assert.equal(typeof logic, "string");
  assert.match(logic as string, /animate\.obj\(o0\)/);
  assert.match(logic as string, /set\.view\(o0, 0\)/);
  assert.match(logic as string, /position\(o0, 80, 140\)/);
});

test("Place hero refusals use plain words instead of compiler jargon", () => {
  const withoutLoad = STRAY_LOAD_ROOM.replace("  load.view(hero_view);\n", "").replace(
    "  set.horizon(74);",
    "  set.horizon(74);\n  animate.obj(o0);\n  set.view(o0, hero_view);\n  position(o0, 80, 140);\n  draw(o0);\n  player.control();",
  );
  const outcome = prepareGuidedPlaceEgo(guidedWorkspace(withoutLoad), {
    room: 1,
    view: 0,
    x: 90,
    y: 140,
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.doesNotMatch(outcome.message, /entry block|literal|writable/i);
    assert.match(outcome.message, /hero|VIEW|LOGIC/);
  }
});
