import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { computed, createApp, effectScope, nextTick, reactive } from "vue";
import type { Launch, RoomLaunches } from "../../src/authoring/launches.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import { createCreateWorkspace } from "../src/shell/useCreateWorkspace.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { useWorkspaceLaunches } from "../src/studio/workspace/useWorkspaceLaunches.ts";
import { useWorkspaceParts } from "../src/studio/workspace/useWorkspaceParts.ts";
import {
  useWorkspaceSession,
  type WorkspaceSessionHooks,
} from "../src/studio/workspace/useWorkspaceSession.ts";
import {
  installProjectLifecycleStorage,
  openLifecycleProject,
  storeLifecycleProject,
  submitLifecycleLogic,
} from "./projectLifecycleFixture.ts";

const { records } = installProjectLifecycleStorage();

const initial: Launch = { id: "practice", name: "Practice", flags: { "1": false } };
const alternative: Launch = { id: "other", name: "Other" };
const world = (entries: Launch[]) =>
  JSON.stringify({
    rooms: { "1": { title: "Home" }, "2": { title: "Meadow" } },
    launches: { "1": { entries } },
  });

async function openOwner(t: TestContext, name: string, onAdmit?: () => Promise<void>) {
  const owner = await openLifecycleProject(
    await storeLifecycleProject(name, {
      "logic:0": "return;",
      "logic:1": "return;",
      "logic:2": "return;",
      world: world([initial, alternative]),
    }),
    onAdmit,
  );
  t.after(() => owner.dispose());
  await owner.ready;
  await owner.drafts().ready;
  return owner;
}

function mountWorkspace(t: TestContext, first: ProjectSession) {
  let owner = first;
  const state = reactive({
    phase: "running",
    patchTick: 0,
    status: "ready",
    otherTab: false,
    recording: { active: false },
  });
  const launched: Parameters<NonNullable<WorkspaceSessionHooks["runSelectedLaunch"]>>[0][] = [];
  const updateHooks: WorkspaceSessionHooks = {
    async runSelectedLaunch(entry) {
      launched.push(entry);
    },
  };
  const engine = {
    state,
    currentGame: () => undefined,
    getProjectSession: () => owner,
    currentCycle: computed(() => undefined),
    roomMap: {
      currentRoom: computed(() => 1),
      resources: computed(() => ({ scans: new Map(), shared: new Set(), picture: new Set() })),
      graph: computed(() => ({ nodes: [] })),
      analysisStatus: computed(() => "ready"),
    },
    readEngineState: async () => null,
    readObjects: async () => [],
    acquireRuntimePauseLease: async () => ({ release() {} }),
  } as unknown as EngineApi;
  const editor = createWorkspaceEditor(engine);
  const scope = effectScope();
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true });
  t.after(() => {
    scope.stop();
    Reflect.deleteProperty(globalThis, "window");
  });
  const profile = () => PROFILES["2.936"];
  const creating = () => true;
  const workspace = createCreateWorkspace({ panelDock: () => undefined });
  return createApp({}).runWithContext(() =>
    scope.run(() => {
      const project = useWorkspaceSession({
        engine,
        editor,
        profile,
        palette: computed(() => PC_APPEARANCE.palette),
        updateHooks,
      });
      const parts = useWorkspaceParts({ creating, engine, editor, project, workspace, profile });
      const launches = useWorkspaceLaunches({
        creating,
        engine,
        editor,
        project,
        parts,
        profile,
        debug: computed(() => undefined),
      });
      return {
        editor,
        project,
        parts,
        launches,
        launched,
        state,
        engine,
        updateHooks,
        switchOwner(next: ProjectSession) {
          owner = next;
          state.patchTick++;
        },
      };
    })!,
  );
}

function holdStages(t: TestContext, owner: ProjectSession, count?: number) {
  const stage = owner.stage.bind(owner);
  const gate = () => ({
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    finished: Promise.withResolvers<void>(),
  });
  const gates = [gate(), gate(), gate()] as const;
  t.after(() => {
    for (const { release } of gates) release.resolve();
  });
  let calls = 0;
  const held = t.mock.method(
    owner,
    "stage",
    async (changes: Parameters<ProjectSession["stage"]>[0]) => {
      const index = calls++;
      if (count !== undefined && index >= count) return stage(changes);
      const gate = gates[index];
      assert.ok(gate, "Expected a held Launch edit");
      gate.entered.resolve();
      try {
        await gate.release.promise;
        return await stage(changes);
      } finally {
        gate.finished.resolve();
      }
    },
  );
  return { gates, calls: () => calls, stage: held };
}

function editFirst(launches: ReturnType<typeof useWorkspaceLaunches>, fields: Partial<Launch>) {
  const current: RoomLaunches = launches.roomLaunches(1)!;
  const [first, ...others] = current.entries;
  launches.editRoomLaunches(1, {
    ...current,
    entries: [{ ...first!, ...fields }, ...others],
  });
}

test("Walk offers newly planned rooms while a LOGIC still has errors", async (t) => {
  const owner = await openOwner(t, "walk-plan-logic");
  await submitLifecycleLogic(owner, "if (");
  const plan = { rooms: { "3": { title: "Garden", description: "", exits: {} } } };
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Plan", [
      { key: "world", content: JSON.stringify(plan) },
    ]),
    label: "Plan",
    origin: "guided",
    author: "creator",
  });
  const { editor, launches } = mountWorkspace(t, owner);
  const key = "picture:1";
  editor.studioRequests.value = { [key]: { key, room: 1 } };
  editor.open(key);
  assert.deepEqual(launches.pictureWalks.value[key]?.rooms, [{ room: 3, title: "Garden" }]);
});

test("an unused PICTURE can become a room, and an unused VIEW is drawn as a thing", async (t) => {
  const owner = await openOwner(t, "unused-art-actions");
  const { editor, launches } = mountWorkspace(t, owner);
  const offered = (key: string) => {
    editor.open(key);
    assert.equal(launches.unusedArt.value, true, key);
    return launches.contextActions.value.map((action) => action.label);
  };
  assert.deepEqual(offered("picture:9"), ["Trace an image", "Generate", "Make it a room"]);
  assert.deepEqual(offered("view:9"), ["Make cels from an image", "Generate"]);
});

test("Flag and name edits stay visible during staging and the clicked Launch uses both", async (t) => {
  const owner = await openOwner(t, "held-launch-edits");
  const { editor, launches, launched, project } = mountWorkspace(t, owner);
  const {
    gates: [renumber, toggle, rename],
  } = holdStages(t, owner);
  await launches.selectRoomLaunch(1, initial.id);

  editFirst(launches, { flags: { "70": false } });
  await renumber.entered.promise;
  project.draftChanged(true);
  assert.deepEqual(launches.roomLaunches(1)?.entries[0]?.flags, { "70": false });

  editFirst(launches, { flags: { "70": true } });
  editFirst(launches, { name: "New name" });
  const expected = { ...initial, name: "New name", flags: { "70": true } };
  const run = editor.update.value!();
  await launches.selectRoomLaunch(1, alternative.id);
  renumber.release.resolve();
  await toggle.entered.promise;
  await nextTick();
  assert.deepEqual(launches.roomLaunches(1)?.entries[0], expected);
  assert.deepEqual(launched, []);

  toggle.release.resolve();
  await rename.entered.promise;
  assert.deepEqual(launches.roomLaunches(1)?.entries[0], expected);
  assert.deepEqual(launched, []);
  rename.release.resolve();
  await run;
  assert.deepEqual(launched, [{ room: 1, beginning: false, fromMyGame: false, state: expected }]);
  assert.equal(editor.selectedLaunch.value, alternative.id);
});

test("only a room without LOGIC offers a start from the beginning beside its error", async (t) => {
  const owner = await openOwner(t, "launch-without-logic");
  const { editor, engine, launches, project, updateHooks } = mountWorkspace(t, owner);
  updateHooks.runSelectedLaunch = launches.runSelectedLaunch;
  await launches.selectRoomLaunch(1, initial.id);
  const refuse = async (reason: string, unbuiltRoom?: number) => {
    engine.launchRoom = async () => ({
      type: "playedHere",
      id: 1,
      ok: false,
      room: 1,
      x: 0,
      y: 0,
      reason,
      ...(unbuiltRoom === undefined ? {} : { unbuiltRoom }),
    });
    await editor.update.value!();
    assert.equal(editor.error.value, reason);
    return project.missingRoomNotice.value;
  };
  assert.equal(await refuse("Room 1 needs a LOGIC to enter.", 1), true);
  assert.equal(await refuse("Take back to play this game."), false);

  t.mock.method(owner, "update", async () => ({
    status: "refused",
    reason: "The current room needs a LOGIC to re-enter.",
    unbuiltRoom: 1,
    diagnostics: [],
  }));
  await owner.stage([{ key: "logic:1", content: "// Changed\nreturn;" }]);
  await editor.update.value!();
  assert.equal(editor.error.value, "The current room needs a LOGIC to re-enter.");
  assert.equal(project.missingRoomNotice.value, true);
});

test("a rejected Launch edit reports its error and cancels the waiting run", async (t) => {
  const owner = await openOwner(t, "rejected-launch-edit");
  const { editor, launches, launched } = mountWorkspace(t, owner);
  const {
    gates: [stage],
  } = holdStages(t, owner);
  await launches.selectRoomLaunch(1, initial.id);
  editFirst(launches, { flags: { "70": true } });
  await stage.entered.promise;
  const run = editor.update.value!();
  stage.release.reject(new Error("Launch edit could not be saved."));
  await run;
  assert.deepEqual(launched, []);
  assert.equal(editor.error.value, "Launch edit could not be saved.");
  assert.deepEqual(launches.roomLaunches(1)?.entries[0], initial);
  assert.equal(editor.busy.value, false);
});

test("queued Launch and room name edits survive an earlier Launch refusal", async (t) => {
  const owner = await openOwner(t, "retry-queued-launch-edit");
  const {
    gates: [{ entered, release }],
  } = holdStages(t, owner, 1);
  const { editor, launches, launched, parts, project } = mountWorkspace(t, owner);
  await launches.selectRoomLaunch(1, initial.id);
  editFirst(launches, { flags: { "70": true } });
  await entered.promise;
  parts.renameRoom(1, "Garden");
  editFirst(launches, { name: "Latest edit" });
  parts.renameRoom(2, "Clearing");
  parts.renameRoom(1, "Home");
  assert.equal(editor.save.value, "Saving…");
  const run = editor.update.value!();
  release.reject(new Error("Launch edit could not be saved."));
  await run;
  await project.flushWorkspace();
  const expected = { ...initial, name: "Latest edit", flags: { "70": true } };
  assert.deepEqual(
    JSON.parse(String(owner.model.capture().read("world")?.content)).launches["1"].entries[0],
    expected,
  );
  assert.deepEqual(launches.roomLaunches(1)?.entries[0], expected);
  assert.equal(parts.roomName(1), "Home");
  assert.equal(parts.roomName(2), "Clearing");
  assert.equal(editor.save.value, "Draft saved");
  assert.deepEqual(launched, []);
  assert.equal(editor.error.value, "Launch edit could not be saved.");
});

test("a room renamed back to its saved name while a Launch waits stays at that name", async (t) => {
  const owner = await openOwner(t, "reverse-queued-room-rename");
  const {
    gates: [{ entered, release }],
  } = holdStages(t, owner, 1);
  const { editor, launches, parts, project } = mountWorkspace(t, owner);
  editFirst(launches, { name: "Changed Launch" });
  await entered.promise;
  parts.renameRoom(1, "Garden");
  parts.renameRoom(1, "Home");
  assert.equal(editor.save.value, "Saving…");
  assert.equal(editor.pendingChanges.value, true);

  release.resolve();
  await project.flushWorkspace();
  assert.equal(parts.roomName(1), "Home");
  const working = JSON.parse(String(owner.workingSnapshot().read("world")?.content));
  assert.equal(working.rooms["1"].title, "Home");
  assert.equal(working.launches["1"].entries[0].name, "Changed Launch");
  assert.equal(editor.save.value, "Saved");
  assert.equal(editor.pendingChanges.value, false);
  assert.equal(editor.error.value, "");
});

for (const conflict of [false, true]) {
  test(`a queued Launch edit stops when ${conflict ? "the project loses its write lock" : "another tab takes play ownership"}`, async (t) => {
    const owner = await openOwner(t, `read-only-queued-launch-edit-${conflict}`);
    const {
      gates: [{ entered, release }],
      stage,
    } = holdStages(t, owner, 1);
    const { editor, launches, launched, state } = mountWorkspace(t, owner);
    editFirst(launches, { name: "First edit" });
    await entered.promise;
    editFirst(launches, { name: "Queued edit" });
    const run = editor.update.value!();
    if (conflict) owner.stopWrites();
    else state.otherTab = true;
    assert.equal(editor.readOnly.value, true);
    release.resolve();
    await run;
    assert.equal(stage.mock.callCount(), 1);
    assert.deepEqual(launched, []);
    assert.equal(
      launches.roomLaunches(1)?.entries[0]?.name,
      conflict ? initial.name : "First edit",
    );
  });
}

for (const action of ["undo", "run"] as const) {
  test(`${action} waits for a durable Launch save and stops when storage refuses it`, async (t) => {
    const name = `launch-quota-${action}`;
    const owner = await openOwner(t, name);
    const { editor, launches, launched, project } = mountWorkspace(t, owner);
    const undo = t.mock.method(owner, "undo");
    const set = records.set.bind(records);
    const refusal = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === name) throw new DOMException("Test disk full", "QuotaExceededError");
      return set(key, value);
    });
    editFirst(launches, { name: "Keep on retry" });
    await (action === "undo" ? editor.step("undo") : editor.update.value!());
    assert.equal(owner.saveStatus().state, "failed");
    assert.equal(undo.mock.callCount(), 0);
    assert.deepEqual(launched, []);
    assert.match(editor.error.value, /retry/i);
    assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "Keep on retry");
    refusal.mock.restore();
    await project.flushWorkspace();
    assert.equal(owner.saveStatus().state, "saved");
  });
}

for (const launchFirst of [true, false]) {
  test(`Launch edits and both room renames survive when ${launchFirst ? "the Launch" : "a room name"} changes first`, async (t) => {
    const owner = await openOwner(t, `room-rename-beside-launch-${launchFirst}`);
    const { launches, parts, project } = mountWorkspace(t, owner);
    if (launchFirst) editFirst(launches, { name: "Changed Launch" });
    parts.renameRoom(1, "Changed room");
    parts.renameRoom(2, "Clearing");
    if (!launchFirst) editFirst(launches, { name: "Changed Launch" });
    await project.flushWorkspace();
    const saved = JSON.parse(String(owner.model.capture().read("world")?.content));
    const working = JSON.parse(String(owner.workingSnapshot().read("world")?.content));
    assert.equal(saved.launches["1"].entries[0].name, "Changed Launch");
    assert.equal(working.launches["1"].entries[0].name, "Changed Launch");
    assert.equal(working.rooms["1"].title, "Changed room");
    assert.equal(working.rooms["2"].title, "Clearing");
    assert.equal(saved.rooms["1"].title, "Home");
    assert.equal(saved.rooms["2"].title, "Meadow");
  });
}

test("editing Launch JSON in the world document keeps a queued room rename", async (t) => {
  const owner = await openOwner(t, "world-document-launch-repair");
  const { editor, launches, parts, project } = mountWorkspace(t, owner);
  editor.open("world");
  parts.renameRoom(1, "Changed room");
  const source = JSON.parse(project.text("world")!);
  source.launches["1"].entries[0].name = "Edited in world";
  project.edit(editor.selected.value!, JSON.stringify(source));
  await project.flushWorkspace();
  assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "Edited in world");
  const working = JSON.parse(String(owner.workingSnapshot().read("world")?.content));
  assert.equal(working.rooms["1"].title, "Changed room");
});

test("replacing a workspace while a Launch edit is held cancels its queued edit and run", async (t) => {
  const owner = await openOwner(t, "replaced-launch-edit");
  const next = await openOwner(t, "replacement-launch-edit");
  const { editor, launches, launched, switchOwner } = mountWorkspace(t, owner);
  const gate = holdStages(t, owner);
  const first = gate.gates[0];
  await launches.selectRoomLaunch(1, initial.id);
  editFirst(launches, { flags: { "70": false } });
  await first.entered.promise;
  editFirst(launches, { flags: { "70": true } });
  const run = editor.update.value!();
  switchOwner(next);
  await nextTick();
  editor.error.value = "Replacement notice";
  first.release.resolve();
  await run;
  await first.finished.promise;
  assert.equal(gate.calls(), 1);
  assert.deepEqual(launched, []);
  assert.equal(editor.error.value, "Replacement notice");
  assert.deepEqual(launches.roomLaunches(1)?.entries[0], initial);
});

test("a Launch removed during the run's save barrier reports the missing selection", async (t) => {
  const owner = await openOwner(t, "removed-selected-launch");
  const { editor, launches, launched } = mountWorkspace(t, owner);
  const flush = owner.flush.bind(owner);
  t.mock.method(owner, "flush", async () => {
    await owner.stage([{ key: "world", content: world([alternative]) }]);
    await flush();
  });
  await launches.selectRoomLaunch(1, initial.id);
  await editor.update.value!();
  assert.deepEqual(launched, []);
  assert.match(editor.error.value, /Launch.*removed/);
});

test("Undo waits for queued Launch edits and reverses the latest rename", async (t) => {
  const owner = await openOwner(t, "undo-held-launch-edits");
  const { editor, launches, project } = mountWorkspace(t, owner);
  editFirst(launches, { name: "Saved rename" });
  await project.flushWorkspace();
  const {
    gates: [first, second],
  } = holdStages(t, owner);
  editFirst(launches, { name: "First queued rename" });
  await first.entered.promise;
  editFirst(launches, { name: "Second queued rename" });

  const undo = editor.step("undo");
  first.release.resolve();
  await second.entered.promise;
  second.release.resolve();
  await undo;
  await project.flushWorkspace();
  assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "First queued rename");
});

test("Redo checks history after a pending Launch rename replaces the redo branch", async (t) => {
  const owner = await openOwner(t, "redo-held-launch-edit");
  const { editor, launches, project } = mountWorkspace(t, owner);
  editFirst(launches, { name: "Old redo branch" });
  await project.flushWorkspace();
  await editor.step("undo");
  assert.equal(editor.canRedo.value, true);

  const {
    gates: [stage],
  } = holdStages(t, owner);
  const redo = owner.redo.bind(owner);
  let nameAtRedo: string | undefined;
  t.mock.method(owner, "redo", () => {
    const source = owner.model.capture().read("world")!.content;
    nameAtRedo = JSON.parse(String(source)).launches["1"].entries[0].name;
    return redo();
  });
  editFirst(launches, { name: "New branch" });
  await stage.entered.promise;
  const step = editor.step("redo");
  stage.release.resolve();
  await step;
  await project.flushWorkspace();
  assert.equal(nameAtRedo, "New branch");
  assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "New branch");
  assert.equal(editor.canRedo.value, false);
});

test("a rejected Launch edit leaves Undo history intact and explains the failure", async (t) => {
  const owner = await openOwner(t, "undo-rejected-launch-edit");
  const { editor, launches, project } = mountWorkspace(t, owner);
  editFirst(launches, { name: "Saved rename" });
  await project.flushWorkspace();
  const undo = t.mock.method(owner, "undo");
  const {
    gates: [stage],
  } = holdStages(t, owner);
  editFirst(launches, { name: "Refused rename" });
  await stage.entered.promise;
  const step = editor.step("undo");
  stage.release.reject(new Error("Launch edit could not be saved."));
  await step;
  assert.equal(undo.mock.callCount(), 0);
  assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "Saved rename");
  assert.equal(editor.error.value, "Launch edit could not be saved.");
  assert.equal(editor.busy.value, false);
});

test("a Launch edit emitted while Undo waits cannot overtake the history step", async (t) => {
  const owner = await openOwner(t, "launch-emitted-during-undo");
  const { editor, launches, project } = mountWorkspace(t, owner);
  editFirst(launches, { name: "Saved rename" });
  await project.flushWorkspace();
  const held = holdStages(t, owner);
  const [first, second] = held.gates;
  editFirst(launches, { name: "Held rename" });
  await first.entered.promise;
  const undo = editor.step("undo");
  editFirst(launches, { name: "Late rename" });
  first.release.resolve();
  await undo;
  second.release.resolve();
  await project.flushWorkspace();
  assert.equal(held.calls(), 1);
  assert.equal(launches.roomLaunches(1)?.entries[0]?.name, "Saved rename");
});

test("Undo of a draft can start without waiting for a save", async (t) => {
  const owner = await openOwner(t, "ordinary-draft-undo");
  const { editor, project } = mountWorkspace(t, owner);
  project.edit("logic:1", "// Draft\nreturn;");
  const undo = t.mock.method(owner, "undo");
  const step = editor.step("undo");
  assert.equal(undo.mock.callCount(), 1);
  await step;
  assert.equal(owner.workingSnapshot().read("logic:1")?.content, "return;");
});

test("a rejected ordinary Undo leaves the replacement workspace's action and notice intact", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let admissions = 0;
  const owner = await openOwner(t, "undo-retired-owner", async () => {
    if (++admissions !== 2) return;
    entered.resolve();
    await release.promise;
  });
  await submitLifecycleLogic(owner, "// Saved change\nreturn;");
  await owner.flush();
  const next = await openOwner(t, "undo-current-owner");
  const { editor, switchOwner, project } = mountWorkspace(t, owner);
  const step = editor.step("undo");
  await entered.promise;
  switchOwner(next);
  owner.dispose();
  await nextTick();
  editor.error.value = "Replacement notice";
  const finish = project.beginAction(project.getConnection()!);
  try {
    release.reject(new Error("Old Undo failed."));
    await step;
    assert.equal(editor.busy.value, true);
    assert.equal(editor.error.value, "Replacement notice");
  } finally {
    finish();
  }
});

test("a held Undo does not step history or clear a replacement workspace's action", async (t) => {
  const owner = await openOwner(t, "undo-replaced-launch-edit");
  const next = await openOwner(t, "undo-replacement-launch-edit");
  const { editor, launches, switchOwner, project } = mountWorkspace(t, owner);
  const undo = t.mock.method(owner, "undo");
  const {
    gates: [stage],
  } = holdStages(t, owner);
  editFirst(launches, { name: "Held rename" });
  await stage.entered.promise;
  const step = editor.step("undo");
  switchOwner(next);
  await nextTick();
  editor.error.value = "Replacement notice";
  const finish = project.beginAction(project.getConnection()!);
  try {
    stage.release.reject(new Error("Old Launch edit failed."));
    await step;
    assert.equal(undo.mock.callCount(), 0);
    assert.equal(editor.error.value, "Replacement notice");
    assert.equal(editor.busy.value, true);
    assert.equal(launches.roomLaunches(1)?.entries[0]?.name, initial.name);
  } finally {
    finish();
  }
});

for (const key of ["2", "02"]) {
  test(`New launch opens room key ${key} for repair and preserves unrelated world drafts`, async (t) => {
    const owner = await openOwner(t, `new-launch-repair-room-${key}`);
    const { editor, launches, project } = mountWorkspace(t, owner);
    owner.drafts().stage([
      {
        key: "world",
        content: JSON.stringify({
          rooms: { "1": { title: "Home draft" } },
          launches: {
            "1": { entries: [initial, alternative] },
            [key]: {
              entries: [{ id: "broken", name: "Broken", flags: { "5": true, "70": true } }],
            },
          },
        }),
      },
    ]);
    await nextTick();
    editor.open("logic:1");
    editor.actionRoom.value = 1;

    assert.doesNotThrow(() => editor.requestLaunchEditor("new"));
    assert.equal(editor.selected.value, "launches:2");
    assert.match(
      launches.launchRecovery.value.error,
      key === "2" ? /room 2.*room transition/i : /Invalid launches room '02'/,
    );
    assert.ok(JSON.parse(String(owner.workingSnapshot().read("world")?.content)).launches[key]);
    launches.repairSavedLaunches();
    await project.flushWorkspace();
    assert.equal(launches.launchRecovery.value.error, "");
    const draft = JSON.parse(String(owner.workingSnapshot().read("world")?.content));
    assert.equal(draft.rooms["1"].title, "Home draft");
    assert.equal(
      JSON.parse(String(owner.model.capture().read("world")?.content)).rooms["1"].title,
      "Home",
    );
    assert.deepEqual(draft.launches["2"].entries[0].flags, { "70": true });
    assert.equal(Object.hasOwn(draft.launches, "02"), false);

    editor.actionRoom.value = 1;
    editor.requestLaunchEditor("new");
    await project.flushWorkspace();
    assert.equal(editor.selected.value, "launches:1");
    assert.equal(launches.roomLaunches(1)?.entries.at(-1)?.name, "Launch 3");
  });
}

test("New launch opens the requested editor when room keys compete", async (t) => {
  const owner = await openOwner(t, "new-launch-competing-room-keys");
  const { editor, launches, project } = mountWorkspace(t, owner);
  const source = JSON.stringify({
    rooms: { "1": { title: "Home draft" } },
    launches: { "02": { entries: [initial] }, "2": { entries: [alternative] } },
  });
  editor.open("logic:1");
  editor.actionRoom.value = 1;
  owner.drafts().stage([{ key: "world", content: source }]);
  await nextTick();
  editor.requestLaunchEditor("new");
  assert.equal(editor.selected.value, "launches:1");
  assert.match(launches.launchRecovery.value.error, /competing Launch keys.*2.*02/);
  assert.equal(launches.launchRecovery.value.repair, undefined);
  launches.repairSavedLaunches();
  await project.flushWorkspace();
  assert.equal(owner.workingSnapshot().read("world")?.content, source);
});

for (const where of ["other", "same"] as const) {
  test(`a Launch edit queued behind a finished room merges with it (${where} room) and Undo reverses only the edit`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    let hold = false;
    const owner = await openOwner(t, `queued-behind-room-${where}`, async () => {
      if (!hold) return;
      hold = false;
      entered.resolve();
      await release.promise;
    });
    const { launches, editor, project } = mountWorkspace(t, owner);
    const old = JSON.parse(world([initial, alternative]));
    const late: Launch = { id: "late", name: "From the room" };
    const next =
      where === "same"
        ? { ...old, launches: { "1": { entries: [initial, alternative, late] } } }
        : { ...old, launches: { ...old.launches, "2": { entries: [late] } } };
    hold = true;
    const room = owner.submit({
      proposal: owner.model.propose(owner.model.capture(), "Room", [
        { key: "logic:2", content: "set(f40); return;" },
        { key: "world", content: JSON.stringify(next) },
      ]),
      label: "AI: Room",
      origin: "logic",
      author: "agent",
    });
    await entered.promise;
    editFirst(launches, { flags: { "70": true } });
    editFirst(launches, { name: "Renamed" });
    release.resolve();
    assert.equal((await room).status, "committed");
    await project.flushWorkspace();
    assert.equal(editor.error.value, "");
    const savedLaunches = () =>
      JSON.parse(String(owner.model.capture().read("world")!.content)).launches;
    const edited = { ...initial, name: "Renamed", flags: { "70": true } };
    if (where === "other") {
      assert.deepEqual(savedLaunches(), {
        "1": { entries: [edited, alternative] },
        "2": { entries: [late] },
      });
      await owner.undo();
      assert.deepEqual(savedLaunches(), {
        "1": { entries: [{ ...initial, flags: { "70": true } }, alternative] },
        "2": { entries: [late] },
      });
      await owner.undo();
      assert.deepEqual(savedLaunches(), {
        "1": { entries: [initial, alternative] },
        "2": { entries: [late] },
      });
    } else {
      assert.deepEqual(savedLaunches(), { "1": { entries: [edited, alternative] } });
      await owner.undo();
      assert.deepEqual(savedLaunches(), {
        "1": { entries: [{ ...initial, flags: { "70": true } }, alternative] },
      });
      await owner.undo();
      assert.deepEqual(savedLaunches(), { "1": { entries: [initial, alternative, late] } });
    }
  });
}
