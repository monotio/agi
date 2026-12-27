import { ensureDebugController } from "../src/worker/debugLoader.ts";
import { replayHistorySegment } from "./worker-ctx.ts";
import type { HistorySegment } from "../../src/agent/history.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { buildSound } from "../../src/sound/build.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import {
  writeProjectWorkspace,
  readProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { WorkerQueryTimeoutError } from "../src/engine/workerQueries.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import type { ProjectCommitRequest } from "../src/project/gameStorage.ts";
import type {
  BootMessage,
  WorkerControl,
  WorkerInbound,
  WorkerQueryFn,
  WorkerPresentation,
} from "../src/worker/workerProtocol.ts";

async function fixture(
  name: string,
  overrides: Record<string, string | Uint8Array> = {},
  opaqueView = false,
  bootExtra: Partial<BootMessage> = {},
) {
  const documents: Record<string, string | Uint8Array> = {
    "logic:0":
      'if (isset(f5)) { load.pic(0); draw.pic(0); show.pic(); accept.input(); } if (said("look")) { assignn(v80,42); } return;',
    "picture:0": "vis 1\nfill 1,1\nend\n",
    inventory: '[{"name":"key","startingRoom":1},{"name":"coin","startingRoom":2}]',
    words: '[["look",10]]',
    ...overrides,
  };
  let compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  if (opaqueView) {
    const imported = openContainer(compiled.files());
    imported.putResource("view", 255, new Uint8Array([0xff]));
    documents["view:255"] = new Uint8Array([0xff]);
    compiled = compileProjectDocuments({
      files: Object.fromEntries(imported.files),
      documents,
      profileId: "2.936",
    });
  }
  const messages: WorkerControl[] = [];
  const presentations: WorkerPresentation[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (m) => messages.push(m),
    presentation: (m) => presentations.push(m),
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(compiled.files()),
    words: JSON.parse(documents["words"] as string) as [string, number][],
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
  tick();
  tick();
  const boot = messages.find((m) => m.type === "booted");
  assert.ok(boot?.type === "booted" && boot.projectAdmission);
  let id = 0;
  let loseAck = false;
  let tamper = false;
  let holdReply = false;
  let reachedAck: (() => void) | undefined;
  let releaseAck: (() => void) | undefined;
  const query = (async (type, extra) => {
    const queryId = ++id;
    const request = { type, id: queryId, ...extra } as WorkerInbound;
    if (tamper && request.type === "previewUpdate") request.candidate.buildId = "forged";
    onWorkerMessage(ctx, request);
    const reply = messages.findLast((m) => "id" in m && m.id === queryId);
    assert.ok(reply, JSON.stringify(messages.filter((m) => m.type === "error")));
    if (loseAck && type === "previewUpdate") {
      loseAck = false;
      throw new WorkerQueryTimeoutError(queryId, type);
    }
    if (holdReply) {
      holdReply = false;
      await new Promise<void>((resolve) => {
        releaseAck = resolve;
        reachedAck!();
      });
    }
    return reply;
  }) as WorkerQueryFn;
  const admission = createMainProjectAdmission({
    ...boot.projectAdmission,
    query,
    current: () => true,
  });
  const writes: ProjectCommitRequest[] = [];
  const published: string[] = [];
  const session = openProjectSession({
    data: {
      projectId: requireProjectId(name),
      title: "Restart",
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [["look", 10]],
      workspace: writeProjectWorkspace(documents),
    },
    lifetime: "initial",
    admission,
    publish: (_snapshot, _data, outcome) => published.push(outcome?.status ?? "diagnostics"),
    write: async (request) => {
      writes.push(request);
      return {
        commitId: request.commitId,
        workspaceId: request.workspaceId,
        candidateHash: "a",
        documents: request.documents,
        saved: {
          ...request.expected!,
          generation: (request.expected?.generation ?? 0) + 1,
          buildId: request.buildId,
        },
      };
    },
  });
  const edit = (key: string, content: string) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), key, [{ key, content }]),
      label: key,
      origin: "logic",
      author: "creator",
    });
  return {
    ctx,
    messages,
    presentations,
    session,
    writes,
    published,
    edit,
    tick,
    admission,
    holdAck() {
      return {
        reached: new Promise<void>((resolve) => {
          reachedAck = resolve;
          holdReply = true;
        }),
        release() {
          releaseAck?.();
        },
      };
    },
    loseAck: () => {
      loseAck = true;
    },
    tamper: () => {
      tamper = true;
    },
  };
}

for (const restart of [false, true]) {
  test(`Create saves and shows a LOGIC message beside an untouched malformed imported VIEW${restart ? " after restart" : " live"}`, async () => {
    const source =
      'if (isset(f5)) { load.pic(0); draw.pic(0); show.pic(); accept.input(); } if (said("look")) { print("Old room"); } return;';
    const f = await fixture(`opaque-view-${restart}`, { "logic:0": source }, true);
    try {
      const old = f.ctx.run.engine!;
      assert.equal(old.getPictureSurface().visual[161], 1);
      const changed = source.replace("Old room", "Changed room");
      const result = await f.session.submit({
        proposal: f.session.model.propose(f.session.model.capture(), "Change message", [
          { key: "logic:0", content: changed },
          ...(restart ? [{ key: "inventory", content: "[]" }] : []),
        ]),
        label: "Change message",
        origin: "logic",
        author: "creator",
      });
      assert.equal(result.status, restart ? "restartRequired" : "committed");
      await f.session.flush();
      assert.equal(f.session.saveStatus().state, "saved");
      const saved = f.writes.at(-1)!.data;
      assert.equal(readProjectWorkspace(saved.workspace)["logic:0"], changed);
      assert.deepEqual(
        openContainer(new Map(Object.entries(saved.files))).getResource("view", 255),
        new Uint8Array([0xff]),
      );
      if (restart) {
        assert.equal((await f.session.restartWithChanges())?.status, "committed");
        assert.notEqual(f.ctx.run.engine, old);
        f.ctx.fns.stopTimers();
        f.tick();
        f.tick();
      } else assert.equal(f.ctx.run.engine, old);
      onWorkerMessage(f.ctx, { type: "input", text: "look" });
      f.tick();
      f.tick();
      assert.ok(
        decodeTextRows(f.ctx.run.engine!.getPresentation().text).some((row) =>
          row.includes("Changed room"),
        ),
      );
      assert.deepEqual(
        openContainer(f.ctx.run.engine!.containerFiles).getResource("view", 255),
        new Uint8Array([0xff]),
      );
    } finally {
      f.session.dispose();
      f.ctx.fns.stopTimers();
    }
  });
}

test("OBJECT removal is saved in History while the old run continues; acknowledged restart uses the complete candidate and a fresh token", async () => {
  const f = await fixture("restart-inventory");
  try {
    const old = f.ctx.run.engine!;
    const token = f.session.runToken;
    onWorkerMessage(f.ctx, { type: "input", text: "look" });
    f.tick();
    f.tick();
    assert.equal(old.vars[80], 42);
    const outcome = await f.edit("inventory", '[{"name":"key","startingRoom":1}]');
    assert.equal(outcome.status, "restartRequired");
    assert.equal(
      f.session.model.capture().read("inventory")!.content,
      '[{"name":"key","startingRoom":1}]',
    );
    assert.equal(f.session.history.capture().commits.length, 2);
    assert.equal(f.ctx.run.engine, old);
    assert.equal(old.itemLocation(1), 2);
    assert.equal(f.session.pendingRestart?.action, "restart");
    assert.match(f.session.pendingRestart!.reason, /OBJECT/);
    await f.session.flush();
    assert.equal(
      readProjectWorkspace(f.writes[0]!.data.workspace)["inventory"],
      '[{"name":"key","startingRoom":1}]',
    );
    assert.deepEqual(f.published, ["restartRequired"]);
    f.loseAck();
    assert.equal((await f.session.restartWithChanges())?.status, "committed");
    assert.notEqual(f.ctx.run.engine, old);
    assert.notEqual(f.session.runToken, token);
    assert.equal(f.session.runToken, f.ctx.run.projectAdmission!.runToken);
    assert.equal(f.session.pendingRestart, null);
    assert.equal(f.ctx.run.engine!.vars[80], 0);
    assert.equal(f.ctx.run.engine!.itemLocation(1), 0);
    f.ctx.run.engine!.tick();
    assert.equal(f.ctx.run.engine!.getPictureSurface().visual[161], 1);
    assert.equal(f.session.history.capture().commits.length, 2);
    assert.ok(
      f.messages.some(
        (m) =>
          m.type === "historyBatch" &&
          m.batch.events.some((e) => e.cause.kind === "end" && e.cause.reason === "boot"),
      ),
    );
    const replay = replayHistorySegment(recordedSegment(f));
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
    assert.equal(replay.ctx.run.engine!.vars[80], 42);
    assert.equal(replay.ctx.run.engine!.itemLocation(1), 2);
    assert.notDeepEqual(
      Object.fromEntries(replay.ctx.run.engine!.containerFiles),
      Object.fromEntries(f.ctx.run.engine!.containerFiles),
    );
    assert.equal((await f.edit("picture:0", "vis 4\nfill 1,1\nend\n")).status, "committed");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("an acknowledged project restart keeps the CGA screen and starts with its v26", async () => {
  // Player-visible rule: restarting with changes keeps the screen the player picked.
  const f = await fixture("restart-cga", {}, false, { pcDisplay: "cga-rgb" });
  try {
    const old = f.ctx.run.engine!;
    assert.equal(old.pcDisplay, "cga-rgb");
    const outcome = await f.edit("inventory", '[{"name":"key","startingRoom":1}]');
    assert.equal(outcome.status, "restartRequired");
    assert.equal((await f.session.restartWithChanges())?.status, "committed");
    assert.notEqual(f.ctx.run.engine, old);
    assert.equal(f.ctx.run.engine!.pcDisplay, "cga-rgb");
    assert.equal(f.ctx.run.engine!.vars[26], 1);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("project restart prepares its candidate without calling the live host", async () => {
  const f = await fixture("restart-host-boundary");
  try {
    await f.edit("inventory", "[]");
    const old = f.ctx.run.engine;
    const observed: boolean[] = [];
    f.ctx.host.soundDevice = () => {
      observed.push(f.ctx.run.engine === old);
      return 1;
    };
    assert.equal((await f.session.restartWithChanges())?.status, "committed");
    assert.notEqual(f.ctx.run.engine, old);
    assert.equal(observed.includes(true), false, "candidate preparation reached the live host");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("a forged restart refuses before Engine replacement, History changes or storage writes", async () => {
  const f = await fixture("restart-refusal");
  try {
    await f.edit("inventory", "[]");
    await f.session.flush();
    const old = f.ctx.run.engine!;
    const token = f.session.runToken;
    const writes = f.writes.length;
    f.tamper();
    assert.equal((await f.session.restartWithChanges())?.status, "refused");
    await f.session.flush();
    assert.equal(f.ctx.run.engine, old);
    assert.equal(f.session.runToken, token);
    assert.equal(f.writes.length, writes);
    assert.equal(f.session.history.capture().commits.length, 2);
    assert.ok(f.session.pendingRestart);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("restart recompiles current documents before replacing the run; invalid source remains saved with its working image", async () => {
  const f = await fixture("restart-invalid");
  try {
    await f.edit("inventory", "[]");
    await f.edit("logic:0", "if (");
    await f.session.flush();
    const old = f.ctx.run.engine!;
    const writes = f.writes.length;
    assert.equal((await f.session.restartWithChanges())?.status, "diagnostics");
    assert.equal(f.ctx.run.engine, old);
    assert.equal(f.writes.length, writes);
    assert.ok(f.session.pendingRestart);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

/** A room with a hero, a prop that shows its second cel, a tune whose end counts, and answers. */
const LIVELY = {
  "logic:0": `if (isset(f5)) {
  load.pic(0); draw.pic(0); show.pic();
  load.view(0); load.sound(1);
  animate.obj(o0); set.view(o0,0); position(o0,40,100); draw(o0); stop.motion(o0);
  animate.obj(o1); set.view(o1,0); position(o1,100,60); set.cel(o1,1); stop.cycling(o1); draw(o1);
  accept.input();
}
if (isset(f60)) { reset(f60); increment(v60); }
if (said("look")) { print("Old answer"); }
if (said("play")) { sound(1,f60); }
if (said("bag")) { status(); }
if (said("walk")) { reposition.to(o0,70,100); }
return;`,
  "view:0": JSON.stringify({
    loops: [
      {
        cels: [14, 13].map((color) => ({ width: 2, height: 2, pixels: Array(4).fill(color) })),
      },
    ],
  }),
  "sound:1": buildSound([{ notes: [{ duration: 60, freqDivisor: 226, attenuation: 0 }] }]),
  words: '[["look",10],["play",11],["bag",12],["walk",13]]',
};
/** Update as its button does it: the room starts again only when the edit needs it. */
const update = (f: Awaited<ReturnType<typeof fixture>>, key: string, content: string) =>
  f.session.update([{ key, content }], false, { room: f.ctx.run.engine!.vars[0]! });
const say = (f: Awaited<ReturnType<typeof fixture>>, text: string) => {
  onWorkerMessage(f.ctx, { type: "input", text });
  f.tick();
};
const shown = (f: Awaited<ReturnType<typeof fixture>>) =>
  decodeTextRows(f.ctx.run.engine!.getPresentation().text).join("\n");

test("Update keeps the walked hero, the open message, the tune the script waits for and a test recording", async () => {
  const f = await fixture("update-stays", LIVELY);
  try {
    const engine = f.ctx.run.engine!;
    onWorkerMessage(f.ctx, { type: "startRecording", id: 900 });
    say(f, "walk");
    say(f, "play");
    say(f, "look");
    assert.equal(engine.modalKind, "print");
    const changed = LIVELY["logic:0"].replace("Old answer", "New answer");
    assert.equal((await update(f, "logic:0", changed)).status, "committed");
    assert.equal(f.ctx.run.engine, engine);
    assert.equal(engine.modalKind, "print");
    assert.match(shown(f), /Old answer/, "the open message stays");
    onWorkerMessage(f.ctx, { type: "dismissPrint" });
    for (let n = 0; n < 40; n++) f.tick();
    assert.equal(engine.vars[60], 1, "the tune ends and its flag arrives");
    assert.equal(engine["objects"][0]!.x, 70, "the hero stands where he walked");
    assert.equal(f.ctx.run.recording.recording?.tainted ?? null, null);
    say(f, "look");
    f.tick();
    assert.match(shown(f), /New answer/);
    onWorkerMessage(f.ctx, { type: "dismissPrint" });
    f.tick();
    assert.equal((await f.session.undo())?.status, "committed");
    assert.equal(f.ctx.run.engine, engine);
    assert.equal(engine["objects"][0]!.x, 70, "Undo keeps him there too");
    say(f, "look");
    f.tick();
    assert.match(shown(f), /Old answer/);
    const replay = replayHistorySegment(recordedSegment(f));
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

for (const [name, from, to, shows] of [
  [
    "a message shown once",
    "accept.input();",
    'accept.input(); if (!isset(f80)) { set(f80); print("Welcome"); }',
    (f) => assert.match(shown(f), /Welcome/),
  ],
  [
    "a prop's first cel",
    "set.cel(o1,1);",
    "set.cel(o1,0);",
    (f) => assert.equal(f.ctx.run.engine!.getPresentation().visual[60 * 160 + 100], 14),
  ],
  [
    "a prop's priority",
    "set.cel(o1,1);",
    "set.cel(o1,1); set.priority(o1,13);",
    (f) => assert.equal(f.ctx.run.engine!["objects"][1]!.priority, 13),
  ],
  [
    "where the hero starts",
    "position(o0,40,100);",
    "position(o0,20,100);",
    (f) => assert.equal(f.ctx.run.engine!["objects"][0]!.x, 20),
  ],
] as [string, string, string, (f: Awaited<ReturnType<typeof fixture>>) => void][])
  test(`Update starts the room again to show ${name}`, async () => {
    const f = await fixture(`update-shows-${name.replaceAll(/\W/g, "-")}`, LIVELY);
    try {
      say(f, "walk");
      const result = await update(f, "logic:0", LIVELY["logic:0"].replace(from, to));
      assert.equal(result.status, "committed");
      assert.equal("restarted" in result && result.restarted, true);
      f.ctx.fns.stopTimers();
      f.tick();
      f.tick();
      shows(f);
    } finally {
      f.session.dispose();
      f.ctx.fns.stopTimers();
    }
  });

test("an Update with the inventory open is saved at once and goes in when it closes", async () => {
  const f = await fixture("update-inventory", LIVELY);
  try {
    const engine = f.ctx.run.engine!;
    say(f, "bag");
    assert.notEqual(engine.modalKind, null);
    const before = engine.containerFiles;
    const changed = LIVELY["logic:0"].replace("Old answer", "New answer");
    assert.equal((await update(f, "logic:0", changed)).status, "committed");
    await f.session.flush();
    // Closing the page now loses nothing: the project holds the edit.
    assert.equal(readProjectWorkspace(f.writes.at(-1)!.data.workspace)["logic:0"], changed);
    assert.deepEqual(engine.containerFiles, before, "the open inventory runs on");
    assert.notEqual(engine.modalKind, null);
    onWorkerMessage(f.ctx, { type: "dismissPrint" });
    f.tick();
    await settle(f);
    assert.equal(f.ctx.run.engine, engine);
    say(f, "look");
    f.tick();
    assert.match(shown(f), /New answer/);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("a VIEW with a new loop shows where the hero stands, and the timeline replays it", async () => {
  const cel = { width: 2, height: 2, pixels: [14, 14, 14, 14] };
  const f = await fixture("reenter-view", {
    "logic:0":
      "if (isset(f5)) { load.pic(0); draw.pic(0); show.pic(); load.view(0); animate.obj(o0); set.view(o0,0); position(o0,40,100); draw(o0); stop.motion(o0); } return;",
    "view:0": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    const old = f.ctx.run.engine!;
    const token = f.session.runToken;
    const cycles = old.completedCycleSerial;
    const result = await f.edit(
      "view:0",
      JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [4, 4, 4, 4] }] }, { cels: [cel] }] }),
    );
    assert.equal(result.status, "committed");
    assert.equal(f.ctx.run.engine, old);
    assert.equal(f.session.runToken, token);
    assert.equal(f.session.pendingRestart, null);
    assert.equal(old.roomEntryPending, false, "the room does not start again");
    assert.equal(old.completedCycleSerial, cycles);
    f.tick();
    f.tick();
    assert.equal(old.getPresentation().visual[100 * 160 + 40], 4);
    const replay = replayHistorySegment(recordedSegment(f));
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
    assert.deepEqual(
      Object.fromEntries(replay.ctx.run.engine!.containerFiles),
      Object.fromEntries(old.containerFiles),
    );
    assert.equal(replay.ctx.run.engine!.getPresentation().visual[100 * 160 + 40], 4);
    assert.deepEqual(
      readProjectWorkspace(replay.ctx.boot.project!.documents),
      f.session.model.capture().documents(),
    );
    await f.session.flush();
    assert.equal(f.session.history.capture().commits.length, 2);
    assert.equal((await f.session.undo())?.status, "committed");
    assert.equal(f.session.pendingRestart, null);
    old.tick();
    assert.equal(old.getPresentation().visual[100 * 160 + 40], 14);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

/** Everything the timeline has recorded of the first run. */
function recordedSegment(f: Awaited<ReturnType<typeof fixture>>): HistorySegment {
  f.ctx.fns.historyFlush();
  const batches = f.messages.flatMap((m) => (m.type === "historyBatch" ? [m.batch] : []));
  const first = batches.filter((b) => b.segment === batches[0]!.segment);
  return {
    id: first[0]!.segment,
    boot: first[0]!.boot!,
    anchors: first.flatMap((b) => (b.anchor === undefined ? [] : [b.anchor])),
    events: first.flatMap((b) => b.events),
    marks: first.flatMap((b) => b.marks),
    sync: first.flatMap((b) => b.sync),
    clock: first.flatMap((b) => b.clock ?? []),
  };
}

/**
 * Let a room entry still to run take its pass, then wait for the edits that
 * waited for it (the session retries a deferred admission) to settle.
 */
async function settle(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  f.tick();
  if (!f.session.capture().pendingAdmission) return;
  await new Promise<void>((resolve) => {
    const off = f.session.subscribe(() => {
      if (f.session.capture().pendingAdmission) return;
      off();
      resolve();
    });
  });
}

test("quick edits in a row all land once the room's restart has run", async () => {
  // Undo and Redo send edits faster than the game runs a cycle; each one must
  // reach the running game, or Play resumes on an older version of the project.
  // Edits the screen cannot take while the room's entry is still to run wait
  // for it, then land on what the entry drew.
  const cel = { width: 2, height: 2, pixels: [14, 14, 14, 14] };
  const f = await fixture("reenter-quick", {
    "logic:0":
      "if (isset(f5)) { load.pic(0); draw.pic(0); show.pic(); load.view(0); animate.obj(o0); set.view(o0,0); position(o0,40,100); draw(o0); stop.motion(o0); } return;",
    "view:0": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    assert.equal((await f.edit("picture:0", "vis 4\nfill 1,1\nend\n")).status, "committed");
    assert.equal(
      (
        await f.edit(
          "view:0",
          JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [2, 2, 2, 2] }] }] }),
        )
      ).status,
      "committed",
    );
    assert.equal((await f.edit("picture:0", "vis 5\nfill 1,1\nend\n")).status, "committed");
    await settle(f);
    f.tick();
    f.tick();
    const visual = f.ctx.run.engine!.getPresentation().visual;
    assert.equal(visual[100 * 160 + 40], 2, "the hero shows the last VIEW edit");
    assert.equal(visual[50 * 160 + 100], 5, "the room shows the last PICTURE edit");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

// Room 1 keeps the picture room 0 drew, so entering it again would not draw an
// edit to that picture: the edit asks for a restart and the game keeps its bytes.
const INHERITED_BACKGROUND = {
  "logic:0":
    "if (isset(f5)) { if (equaln(v0,0)) { load.pic(0); draw.pic(0); show.pic(); new.room(1); } } if (equaln(v0,1)) { call(1); } return;",
  "logic:1": "if (isset(f5)) { increment(v90); } return;",
};

test("a picture edit in a room that kept the previous picture asks for a restart", async () => {
  const f = await fixture("inherited-background", INHERITED_BACKGROUND);
  try {
    const engine = f.ctx.run.engine!;
    assert.equal(engine.vars[0], 1);
    assert.equal(engine.vars[90], 1);
    assert.equal(engine.getPresentation().visual[50 * 160 + 100], 1);
    const before = new Map([...engine.containerFiles].map(([key, bytes]) => [key, bytes.slice()]));
    const result = await f.edit("picture:0", "vis 3\nfill 1,1\nend\n");
    assert.equal(result.status, "restartRequired");
    f.tick();
    f.tick();
    const after = f.ctx.run.engine!;
    assert.equal(after.vars[90], 1, "the room was not entered again");
    assert.deepEqual(after.containerFiles, before, "the game keeps its picture bytes");
    assert.equal(after.getPresentation().visual[50 * 160 + 100], 1);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("a picture edit right after a room code edit in that room asks for a restart", async () => {
  const f = await fixture("inherited-background-quick", INHERITED_BACKGROUND);
  try {
    const logic = await f.edit(
      "logic:1",
      "if (isset(f5)) { increment(v90); assignn(v91,2); } return;",
    );
    assert.equal(logic.status, "committed");
    assert.equal(f.ctx.run.engine!.roomEntryPending, true);
    const before = new Map(f.ctx.run.engine!.containerFiles);
    await f.edit("picture:0", "vis 3\nfill 1,1\nend\n");
    await settle(f);
    assert.notEqual(f.session.pendingRestart, null, "the picture edit asks for a restart");
    f.tick();
    const engine = f.ctx.run.engine!;
    assert.deepEqual(engine.containerFiles, before, "the game keeps its picture bytes");
    assert.equal(engine.vars[90], 2, "the room code edit entered the room again");
    assert.equal(engine.vars[91], 2);
    assert.equal(engine.getPresentation().visual[50 * 160 + 100], 1);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("an edit to a VIEW stamped into the picture and then unloaded shows at once", async () => {
  const cel = { width: 2, height: 2, pixels: [14, 14, 14, 14] };
  const f = await fixture("reenter-stamped", {
    "logic:0":
      "if (isset(f5)) { load.pic(0); draw.pic(0); load.view(1); add.to.pic(1,0,0,40,100,4,0); discard.view(1); show.pic(); } return;",
    "view:1": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    assert.equal(f.ctx.run.engine!.getPresentation().visual[100 * 160 + 40], 14);
    const result = await f.edit(
      "view:1",
      JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [4, 4, 4, 4] }] }] }),
    );
    assert.equal(result.status, "committed");
    assert.equal(f.session.pendingRestart, null);
    f.tick();
    f.tick();
    assert.equal(f.ctx.run.engine!.getPresentation().visual[100 * 160 + 40], 4);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("Play shows an edit to a VIEW its room stamped into the picture", async () => {
  const cel = { width: 2, height: 2, pixels: [14, 14, 14, 14] };
  const f = await fixture("play-stamped", {
    "logic:0":
      "if (isset(f5)) { load.pic(0); draw.pic(0); load.view(0); add.to.pic(0,0,0,40,100,4,0); discard.view(0); show.pic(); } return;",
    "view:0": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    onWorkerMessage(f.ctx, { type: "projectCreate", id: 900 });
    const result = await f.edit(
      "view:0",
      JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [4, 4, 4, 4] }] }] }),
    );
    assert.equal(result.status, "committed");
    onWorkerMessage(f.ctx, { type: "projectPlay", id: 901 });
    const reply = f.messages.findLast((m) => m.type === "projectPlayed");
    assert.ok(reply?.type === "projectPlayed" && reply.ok, JSON.stringify(reply));
    assert.equal(reply.restartedRoom, undefined, "where the player left the game");
    f.tick();
    f.tick();
    assert.equal(f.ctx.run.engine!.getPresentation().visual[100 * 160 + 40], 4);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("a test recording that sees the room restart for an edit is marked changed", async () => {
  // The recording cannot replay a change to the game's resources, so it must
  // not offer itself as a clean test.
  const source =
    "if (isset(f5)) { assignn(v80,1); load.pic(0); draw.pic(0); show.pic(); accept.input(); } return;";
  const f = await fixture("reenter-recording", { "logic:0": source });
  try {
    onWorkerMessage(f.ctx, { type: "startRecording", id: 900 });
    const result = await f.edit("logic:0", source.replace("v80,1", "v80,2"));
    assert.equal(result.status, "committed");
    assert.equal(
      f.ctx.run.recording.recording?.tainted,
      "Game resources changed during recording.",
    );
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("the session keeps the pending notice and running token until replacement acknowledgement", async () => {
  const f = await fixture("restart-ack-fence");
  let held: ReturnType<typeof f.holdAck> | undefined;
  try {
    await f.edit("inventory", "[]");
    await f.session.flush();
    const token = f.session.runToken;
    const writes = f.writes.length;
    held = f.holdAck();
    const restart = f.session.restartWithChanges();
    await held.reached;
    assert.notEqual(f.ctx.run.projectAdmission!.runToken, token);
    assert.equal(f.session.runToken, token);
    assert.ok(f.session.pendingRestart);
    assert.deepEqual(f.published, ["restartRequired"]);
    assert.equal(f.writes.length, writes);
    held.release();
    assert.equal((await restart)?.status, "committed");
    assert.equal(f.session.pendingRestart, null);
    assert.deepEqual(f.published, ["restartRequired", "committed"]);
  } finally {
    held?.release();
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("Create keeps progress temporary and Play autosave leaves the saved pending candidate to the session", async () => {
  const f = await fixture("restart-autosave-owner");
  try {
    onWorkerMessage(f.ctx, { type: "projectCreate", id: 900 });
    assert.equal((await f.edit("picture:0", "vis 4\nfill 1,1\nend\n")).status, "committed");
    await f.edit("inventory", '[{"name":"key","startingRoom":1}]');
    await f.session.flush();
    assert.equal(f.ctx.fns.autosave(true), false, "Create progress stays temporary");
    onWorkerMessage(f.ctx, { type: "projectPlay" });
    f.tick();
    assert.equal(f.ctx.fns.autosave(true), true);
    const progress = f.presentations.findLast((m) => m.type === "autosave");
    assert.ok(progress?.type === "autosave");
    assert.equal(progress.files, undefined);
    assert.equal(f.ctx.run.engine!.itemLocation(1), 2);
    assert.equal(
      readProjectWorkspace(f.writes.at(-1)!.data.workspace)["inventory"],
      '[{"name":"key","startingRoom":1}]',
    );
    assert.equal(f.session.pendingRestart?.action, "restart");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("acknowledged project restart ends Playtest recording and starts a fresh history segment", async () => {
  const f = await fixture("restart-recording");
  try {
    onWorkerMessage(f.ctx, { type: "startRecording", id: 900 });
    assert.ok(f.ctx.run.recording.recording);
    const oldSegment = f.ctx.history.segment;
    await f.edit("inventory", "[]");
    assert.ok(f.ctx.run.recording.recording, "a pending candidate keeps recording the old run");
    assert.equal((await f.session.restartWithChanges())?.status, "committed");
    f.ctx.fns.stopTimers();
    assert.equal(f.ctx.run.recording.recording, null);
    assert.ok(f.messages.some((m) => m.type === "recordingReset"));
    f.tick();
    assert.notEqual(f.ctx.history.segment, oldSegment);
    onWorkerMessage(f.ctx, { type: "startRecording", id: 901 });
    assert.ok(f.ctx.run.recording.recording, "the replacement run can start a new Playtest");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

// A room's earlier drawing never proves what its next entry draws: a picture
// drawn once under a flag, at a later cycle, or by code an edit removed stays
// as it was when the room is entered again. The visual edit asks for a restart
// and the game keeps its bytes, rather than reporting Applied over the old screen.
for (const [name, logic0, edited] of [
  [
    "draws once under a flag",
    "if (isset(f5)) { increment(v83); assignn(v81,1); } if (!isset(f201)) { set(f201); load.pic(0); draw.pic(0); show.pic(); } return;",
    "if (isset(f5)) { increment(v83); assignn(v81,2); } if (!isset(f201)) { set(f201); load.pic(0); draw.pic(0); show.pic(); } return;",
  ],
  [
    "draws only on its third cycle",
    "increment(v84); if (equaln(v84,3)) { load.pic(0); draw.pic(0); show.pic(); } if (isset(f5)) { increment(v83); assignn(v81,1); } return;",
    "increment(v84); if (equaln(v84,3)) { load.pic(0); draw.pic(0); show.pic(); } if (isset(f5)) { increment(v83); assignn(v81,2); } return;",
  ],
  [
    "loses its drawing code to the first edit",
    "if (isset(f5)) { increment(v83); assignn(v81,1); load.pic(0); draw.pic(0); show.pic(); } return;",
    "if (isset(f5)) { increment(v83); assignn(v81,2); } return;",
  ],
] as const) {
  test(`a picture edit right after a code edit to a room that ${name} asks for a restart`, async () => {
    const f = await fixture(`redraw-${name.replaceAll(" ", "-")}`, { "logic:0": logic0 });
    try {
      for (let i = 0; i < 6; i++) f.tick();
      assert.equal(f.ctx.run.engine!.getPresentation().visual[50 * 160 + 100], 1);
      assert.equal((await f.edit("logic:0", edited)).status, "committed");
      const before = new Map(f.ctx.run.engine!.containerFiles);
      await f.edit("picture:0", "vis 3\nfill 1,1\nend\n");
      await settle(f);
      for (let i = 0; i < 4; i++) f.tick();
      const engine = f.ctx.run.engine!;
      assert.equal(engine.vars[81], 2, "the room entered again on its edited code");
      assert.notEqual(f.session.pendingRestart, null, "the picture edit asks for a restart");
      assert.match(
        f.session.pendingRestart!.reason,
        /^(This room keeps its picture when it starts again\.|The game can't update the picture on screen right now\.)$/,
        "in plain words",
      );
      assert.deepEqual(engine.containerFiles, before, "the game keeps its picture bytes");
      assert.equal(engine.getPresentation().visual[50 * 160 + 100], 1);
    } finally {
      f.session.dispose();
      f.ctx.fns.stopTimers();
    }
  });
}

test("an edit to a VIEW a room stamped only once shows where the game stands", async () => {
  const cel = { width: 2, height: 2, pixels: [7, 7, 7, 7] };
  const f = await fixture("stamped-once", {
    "logic:0":
      "if (!isset(f201)) { set(f201); load.pic(0); draw.pic(0); load.view(1); add.to.pic(1,0,0,40,100,4,0); discard.view(1); show.pic(); } return;",
    "view:1": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    assert.equal(f.ctx.run.engine!.getPresentation().visual[100 * 160 + 40], 7);
    await f.edit(
      "view:1",
      JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [5, 5, 5, 5] }] }] }),
    );
    await settle(f);
    for (let i = 0; i < 4; i++) f.tick();
    const engine = f.ctx.run.engine!;
    assert.equal(f.session.pendingRestart, null);
    assert.equal(engine.getPresentation().visual[100 * 160 + 40], 5);
    assert.equal(engine.getPresentation().visual[50 * 160 + 100], 1, "the picture stays");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

test("a stamped VIEW edit while a message waits keeps the message and shows the new art", async () => {
  const cel = { width: 2, height: 2, pixels: [7, 7, 7, 7] };
  const source =
    'if (isset(f5)) { load.pic(0); draw.pic(0); load.view(1); add.to.pic(1,0,0,40,100,4,0); discard.view(1); show.pic(); accept.input(); } if (said("look")) { print("Wait"); } return;';
  const f = await fixture("message-stamped", {
    "logic:0": source,
    "view:1": JSON.stringify({ loops: [{ cels: [cel] }] }),
  });
  try {
    const engine = f.ctx.run.engine!;
    onWorkerMessage(f.ctx, { type: "input", text: "look" });
    f.tick();
    assert.equal(engine.modalKind, "print");
    assert.equal(
      (
        await f.session.update([
          { key: "logic:0", content: source.replace('print("Wait")', 'print("Edited wait")') },
        ])
      ).status,
      "committed",
    );
    assert.equal(engine.modalKind, "print");
    const result = await f.edit(
      "view:1",
      JSON.stringify({ loops: [{ cels: [{ ...cel, pixels: [5, 5, 5, 5] }] }] }),
    );
    assert.equal(result.status, "committed");
    assert.equal(f.session.pendingRestart, null);
    assert.equal(engine.modalKind, "print");
    assert.equal(engine.getPresentation().visual[100 * 160 + 40], 5);
    onWorkerMessage(f.ctx, { type: "dismissPrint" });
    f.tick();
    f.tick();
    assert.equal(engine.modalKind, null);
    assert.equal(engine.getPresentation().visual[100 * 160 + 40], 5);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

for (const withLaunch of [false, true, "other"] as const) {
  test(`deleting the current room restarts from the beginning${withLaunch === "other" ? " when another room is selected" : withLaunch ? " with a room launch" : " on reentry"}`, async () => {
    const f = await fixture(`deleted-room-${withLaunch}`, {
      "logic:0": "if (equaln(v0,0)) { new.room(1); } if (equaln(v0,1)) { call(1); } return;",
      "logic:1": "return;",
      "logic:2": "return;",
      "logic:3": "return;",
    });
    try {
      f.ctx.run.engine!.vars[80] = 77;
      f.ctx.run.engine!.reenterRoom(3);
      f.tick();
      assert.equal(f.ctx.run.engine!.vars[0], 3);
      const result = await f.session.update(
        [{ key: "logic:3", content: null }],
        true,
        withLaunch ? { room: withLaunch === "other" ? 2 : 3 } : undefined,
      );
      assert.equal(result.status, "committed");
      f.ctx.fns.stopTimers();
      f.tick();
      f.tick();
      assert.equal(f.ctx.run.engine!.vars[0], 1);
      assert.equal(
        f.ctx.run.engine!.vars[80],
        0,
        "the beginning clears the earlier run's game state",
      );
      assert.equal(openContainer(f.ctx.run.engine!.containerFiles).getResource("logic", 3), null);
    } finally {
      f.session.dispose();
      f.ctx.fns.stopTimers();
    }
  });
}

test("Debug still stops at the first instruction when the active room is deleted", async () => {
  const f = await fixture("deleted-room-debug", {
    "logic:0": "if (equaln(v0,0)) { new.room(1); } return;",
    "logic:1": "return;",
    "logic:3": "return;",
  });
  try {
    f.ctx.run.engine!.reenterRoom(3);
    f.tick();
    await ensureDebugController(f.ctx);
    onWorkerMessage(f.ctx, { type: "debugAttach", id: 900 });
    assert.ok(f.messages.some((m) => m.type === "debugAttached"));
    const result = await f.session.update([{ key: "logic:3", content: null }], true, {
      room: 3,
      debug: true,
      state: { seed: 1234 },
      fromMyGame: true,
    });
    assert.equal(result.status, "committed");
    f.ctx.fns.stopTimers();
    assert.notEqual(
      f.ctx.run.debugger.stopId,
      null,
      "Debug stops the replacement before its first instruction",
    );
    assert.equal(f.ctx.run.rng.word, 1234, "the launch keeps its explicit seed");
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

/** Let the game play on its own timers, which tell the page when it stops. */
function timed(t: TestContext, ctx: Awaited<ReturnType<typeof fixture>>["ctx"]) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 10_000;
  ctx.ports.now = () => now;
  return () => {
    ctx.fns.startTimers();
    now += 1_000;
    t.mock.timers.tick(1_000);
  };
}

test("catching up with a plan and tests leaves a stopped game alone until an explicit Launch", async (t) => {
  const f = await fixture(
    "stopped-plan",
    {
      "logic:0": "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;",
      "logic:1": "return;",
      "logic:2": "assignn(v80,42); return;",
    },
    false,
    { progressMode: "create" },
  );
  t.after(() => {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  });
  const play = timed(t, f.ctx);
  await f.edit("logic:1", "if (isset(f5)) { random(77,77,v201); load.pic(v201); } return;");
  play();
  const stopped = f.ctx.run.cycle.stopped;
  assert.ok(stopped);
  const changes = [
    {
      key: "world",
      content: JSON.stringify({ rooms: {}, facts: { key: "On the desk" }, quests: {} }),
    },
    { key: "tests", content: JSON.stringify({ format: "monotio.agi.tests.v2", tests: [] }) },
  ];
  await f.session.update(changes);
  await f.session.update([]);
  assert.equal(f.ctx.run.cycle.stopped, stopped);
  assert.equal(f.messages.filter((message) => message.type === "error").length, 1);
  const result = await f.session.update(
    [{ key: "world", content: changes[0]!.content.replace("desk", "shelf") }],
    true,
    { room: 2, state: {} },
  );
  assert.equal(result.status, "committed");
  play();
  assert.equal(f.ctx.run.engine!.vars[80], 42);
});

test("an Update whose room stops at its first command has still updated the game", async (t) => {
  const f = await fixture(
    "stops-at-entry",
    { "logic:0": "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;", "logic:1": "return;" },
    false,
    { progressMode: "create" },
  );
  try {
    const source = "if (isset(f5)) { random(77,77,v201); load.pic(v201); } return;";
    // A launch with a state of its own replaces the run, and the room starts within the Update.
    const launch = { room: 1, state: {} };
    const result = await f.session.update([{ key: "logic:1", content: source }], true, launch);
    assert.equal(result.status, "committed");
    assert.equal(f.session.model.capture().read("logic:1")?.content, source);
    timed(t, f.ctx)();
    const stops = f.messages.filter((message) => message.type === "error");
    assert.deepEqual(
      stops.map((message) => message.type === "error" && message.fault?.logic),
      [1],
    );
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});

for (const way of [
  "Update",
  "Update and restart",
  "a restart that names no room",
  "Undo",
  "a change from the Agent",
  "a new number",
] as const)
  test(`a game that stopped on an error starts its room again by itself when ${way} mends it`, async (t) => {
    const good = "if (isset(f5)) { increment(v83); } increment(v84); return;";
    const f = await fixture(
      `mended-by-${way.toLowerCase().replaceAll(" ", "-")}`,
      {
        "logic:0": "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;",
        "logic:1": good,
        "picture:5": "vis 1\nfill 1,1\nend\n",
      },
      false,
      { progressMode: "create" },
    );
    const play = timed(t, f.ctx);
    try {
      const bad = good.replace("increment(v83);", "random(77,77,v201); load.pic(v201);");
      assert.equal((await f.edit("logic:1", bad)).status, "committed");
      play();
      const stops = () => f.messages.filter((message) => message.type === "error").length;
      assert.equal(stops(), 1);
      assert.ok(f.ctx.run.cycle.stopped);

      const picture = f.session.model.capture().read("picture:5")!.content;
      const result =
        way === "Undo"
          ? await f.session.undo()
          : way === "a change from the Agent"
            ? await f.edit("logic:1", good)
            : way === "a new number"
              ? await f.session.update(
                  [
                    { key: "picture:5", content: null },
                    { key: "picture:77", content: picture },
                  ],
                  false,
                  undefined,
                  { key: "picture:5", number: 77 },
                )
              : await f.session.update(
                  [{ key: "logic:1", content: good }],
                  way !== "Update",
                  way === "a restart that names no room" ? undefined : { room: 1 },
                );
      assert.equal(result?.status, "committed");
      play();
      assert.equal(f.ctx.run.cycle.stopped, null);
      assert.equal(stops(), 1, "the game plays on");
      assert.ok(f.ctx.run.engine!.vars[84]! > 0);
    } finally {
      f.session.dispose();
      f.ctx.fns.stopTimers();
    }
  });

test("a game that stopped at a room nobody has made goes in once a change makes it, and other changes save", async (t) => {
  const f = await fixture(
    "made-later",
    {
      "logic:0": "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;",
      "logic:1": "if (isset(f200)) { assignn(v200,5); new.room.v(v200); } return;",
    },
    false,
    { progressMode: "create" },
  );
  const play = timed(t, f.ctx);
  try {
    f.ctx.run.engine!.flags[200] = 1;
    play();
    assert.equal(f.ctx.run.cycle.stopped?.unbuiltRoom, 5);
    assert.equal((await f.edit("logic:7", "return;")).status, "committed");
    play();
    assert.equal(f.ctx.run.cycle.stopped?.unbuiltRoom, 5);
    assert.equal((await f.edit("logic:5", "increment(v84); return;")).status, "committed");
    play();
    assert.equal(f.ctx.run.cycle.stopped, null);
    assert.equal(f.ctx.run.engine!.vars[0], 5);
    assert.ok(f.ctx.run.engine!.vars[84]! > 0);
  } finally {
    f.session.dispose();
    f.ctx.fns.stopTimers();
  }
});
