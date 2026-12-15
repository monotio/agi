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
import { ProjectDraft } from "../../src/authoring/projectDraft.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { prepareGuidedPlaceEgo, type GuidedContext } from "../../src/authoring/guidedProject.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { buildSound } from "../../src/sound/build.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import type { ProjectCommitRequest } from "../src/project/gameStorage.ts";
import type {
  BootMessage,
  WorkerControl,
  WorkerInbound,
  WorkerPresentation,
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
  const presentations: WorkerPresentation[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => messages.push(message),
    presentation: (message) => presentations.push(message),
    now: () => now,
  });
  ctx.host = createEngineHost(ctx);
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
  const writes: ProjectCommitRequest[] = [];
  const session = openProjectSession({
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
  return { ctx, session, writes, presentations, tick, documents };
}

async function renumberViewFixture(name: string, loaded: boolean) {
  const fixture = await renumberFixture(
    name,
    ROOM_ENTRY(
      loaded
        ? "animate.obj(o0); load.view(1); set.view(o0, 1); position(o0, 80, 140); draw(o0); player.control();"
        : "",
    ),
  );
  const engine = fixture.ctx.run.engine!;
  if (loaded) assert.deepEqual(engine.roomResources().view, [1]);
  else assert.deepEqual(engine.roomResources().view, []);
  const plan = prepareProjectRenumber({
    documents: fixture.documents,
    key: "view:1",
    number: 0,
    profile: PROFILE,
  });
  assert.ok(plan.ok);
  const changes = diffProjectDocuments(fixture.documents, plan.documents);
  return { ...fixture, plan, changes, engine };
}

test("renumbering an unreferenced VIEW restarts through the room launch fallback", async () => {
  const fixture = await renumberViewFixture("p131-unreferenced-view", false);
  try {
    const launchModule = await import("../src/studio/workspace/changeNumberLaunch.ts").catch(
      () => null,
    );
    const launch = launchModule?.renumberLaunch({
      key: "view:1",
      targetKey: "view:0",
      selectedRoom: undefined,
      actionRoom: 1,
      currentRoom: 1,
    });
    const result = await fixture.session.update(fixture.changes, true, launch, {
      key: "view:1",
      number: 0,
    });
    assert.equal(result.status, "committed", "reason" in result ? result.reason : undefined);
    fixture.ctx.fns.stopTimers();
    fixture.tick();
    fixture.tick();
    assert.equal(fixture.ctx.run.engine!.vars[0], 1);
    assert.deepEqual(fixture.ctx.run.engine!.roomResources().view, []);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

test("renumbering a loaded VIEW restarts without restoring the removed cache entry", async () => {
  const fixture = await renumberViewFixture("p131-loaded-view", true);
  try {
    const result = await fixture.session.update(
      fixture.changes,
      true,
      { room: 1 },
      {
        key: "view:1",
        number: 0,
      },
    );
    assert.equal(result.status, "committed", "reason" in result ? result.reason : undefined);
    fixture.ctx.fns.stopTimers();
    fixture.tick();
    fixture.tick();
    assert.deepEqual(fixture.ctx.run.engine!.roomResources().view, [0]);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

test("renumbering the room PICTURE restarts without restoring the removed resource", async () => {
  const fixture = await renumberFixture("p131-loaded-picture", ROOM_ENTRY());
  try {
    assert.deepEqual(fixture.ctx.run.engine!.roomResources().picture, [0]);
    const plan = prepareProjectRenumber({
      documents: fixture.documents,
      key: "picture:0",
      number: 1,
      profile: PROFILE,
    });
    assert.ok(plan.ok);
    const changes = diffProjectDocuments(fixture.documents, plan.documents);
    const result = await fixture.session.update(
      changes,
      true,
      { room: 1 },
      {
        key: "picture:0",
        number: 1,
      },
    );
    assert.equal(result.status, "committed", "reason" in result ? result.reason : undefined);
    fixture.ctx.fns.stopTimers();
    fixture.tick();
    fixture.tick();
    assert.deepEqual(fixture.ctx.run.engine!.roomResources().picture, [1]);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

test("renumbering a playing SOUND restarts without restoring the removed playback", async () => {
  const fixture = await renumberFixture(
    "p131-playing-sound",
    ROOM_ENTRY("set(f9); load.sound(1); sound(1, f60);"),
    {},
    undefined,
    {
      "sound:1": buildSound([{ notes: [{ duration: 6000, freqDivisor: 226, attenuation: 0 }] }]),
    },
  );
  try {
    assert.ok(
      fixture.presentations.some((message) => message.type === "sound" && message.soundNum === 1),
    );
    const plan = prepareProjectRenumber({
      documents: fixture.documents,
      key: "sound:1",
      number: 0,
      profile: PROFILE,
    });
    assert.ok(plan.ok);
    const changes = diffProjectDocuments(fixture.documents, plan.documents);
    const result = await fixture.session.update(
      changes,
      true,
      { room: 1 },
      {
        key: "sound:1",
        number: 0,
      },
    );
    assert.equal(result.status, "committed", "reason" in result ? result.reason : undefined);
    fixture.ctx.fns.stopTimers();
    fixture.tick();
    fixture.tick();
    const sounds = fixture.presentations.filter((message) => message.type === "sound");
    const last = sounds.at(-1);
    assert.equal(last?.type === "sound" ? last.soundNum : undefined, 0);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

test("renumber restart refusal keeps the admission reason", async () => {
  const fixture = await renumberFixture("p131-renumber-reason", ROOM_ENTRY());
  try {
    const plan = prepareProjectRenumber({
      documents: fixture.documents,
      key: "logic:1",
      number: 2,
      profile: PROFILE,
    });
    assert.ok(plan.ok);
    const changes = diffProjectDocuments(fixture.documents, plan.documents);
    const result = await fixture.session.update(changes, false, undefined, {
      key: "logic:1",
      number: 2,
    });
    assert.equal(result.status, "restartRequired");
    assert.ok("reason" in result, JSON.stringify(result));
    assert.match(result.reason, /This change removes LOGIC 1/);
  } finally {
    fixture.session.dispose();
    fixture.ctx.fns.stopTimers();
  }
});

test("renumber launch fallback keeps a restart launch for every room context", async () => {
  const module = await import("../src/studio/workspace/changeNumberLaunch.ts").catch(() => null);
  assert.ok(module?.renumberLaunch, "Change number owns a launch fallback");
  const { renumberLaunch } = module;
  assert.deepEqual(
    renumberLaunch({
      key: "logic:1",
      targetKey: "logic:2",
      selectedRoom: 1,
      actionRoom: 1,
      currentRoom: 1,
    }),
    { room: 2 },
  );
  assert.deepEqual(
    renumberLaunch({
      key: "view:1",
      targetKey: "view:0",
      selectedRoom: undefined,
      actionRoom: 1,
      currentRoom: 8,
    }),
    { room: 1 },
  );
  assert.deepEqual(
    renumberLaunch({
      key: "view:1",
      targetKey: "view:0",
      selectedRoom: undefined,
      actionRoom: undefined,
      currentRoom: 8,
    }),
    { room: 8 },
  );
  assert.deepEqual(
    renumberLaunch({
      key: "view:1",
      targetKey: "view:0",
      selectedRoom: undefined,
      actionRoom: undefined,
      currentRoom: 8,
      beginning: true,
    }),
    { room: 8, beginning: true },
  );
  assert.deepEqual(
    renumberLaunch({
      key: "view:1",
      targetKey: "view:0",
      selectedRoom: undefined,
      actionRoom: undefined,
      currentRoom: null,
    }),
    { room: 0, beginning: true },
  );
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
    draft: new ProjectDraft(compiled.documents()),
    files: Object.fromEntries(compiled.files()),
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
