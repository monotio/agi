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
} from "./projectLifecycleFixture.ts";

installProjectLifecycleStorage();

const initial: Launch = { id: "practice", name: "Practice", flags: { "1": false } };
const alternative: Launch = { id: "other", name: "Other" };
const world = (entries: Launch[]) =>
  JSON.stringify({ rooms: { "1": { title: "Home" } }, launches: { "1": { entries } } });

async function openOwner(t: TestContext, name: string) {
  const owner = await openLifecycleProject(
    await storeLifecycleProject(name, {
      "logic:0": "return;",
      "logic:1": "return;",
      world: world([initial, alternative]),
    }),
  );
  t.after(() => owner.dispose());
  await owner.ready;
  await owner.drafts().ready;
  return owner;
}

function mountWorkspace(t: TestContext, first: ProjectSession) {
  let owner = first;
  const state = reactive({ phase: "running", patchTick: 0, status: "ready", otherTab: false });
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
        launches,
        launched,
        switchOwner(next: ProjectSession) {
          owner = next;
          state.patchTick++;
        },
      };
    })!,
  );
}

function holdStages(t: TestContext, owner: ProjectSession) {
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
  t.mock.method(owner, "stage", async (changes: Parameters<ProjectSession["stage"]>[0]) => {
    const gate = gates[calls++];
    assert.ok(gate, "Expected a held Launch edit");
    gate.entered.resolve();
    try {
      await gate.release.promise;
      return await stage(changes);
    } finally {
      gate.finished.resolve();
    }
  });
  return { gates, calls: () => calls };
}

function editFirst(launches: ReturnType<typeof useWorkspaceLaunches>, fields: Partial<Launch>) {
  const current: RoomLaunches = launches.roomLaunches(1)!;
  const [first, ...others] = current.entries;
  launches.editRoomLaunches(1, {
    ...current,
    entries: [{ ...first!, ...fields }, ...others],
  });
}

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
