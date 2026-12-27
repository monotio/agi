import assert from "node:assert/strict";
import { test } from "node:test";
import { computed, createApp, effectScope, nextTick, onScopeDispose, reactive } from "vue";
import { useWorkspaceParts } from "../src/studio/workspace/useWorkspaceParts.ts";
import { createCreateWorkspace } from "../src/shell/useCreateWorkspace.ts";
import { ProjectModel } from "../../src/authoring/projectModel.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { prepareProjectRenumber } from "../../src/authoring/projectRenumber.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import type { ProjectChange, ProjectContent } from "../../src/authoring/projectContent.ts";
import { openProjectSession, type ProjectSession } from "../src/project/projectSession.ts";
import { sha256Hex } from "../../src/crypto.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import { useWorkspaceDebug } from "../src/studio/workspace/useWorkspaceDebug.ts";
import { useWorkspaceRenumber } from "../src/studio/workspace/useWorkspaceRenumber.ts";
import {
  useWorkspaceSession,
  type WorkspaceSessionHooks,
} from "../src/studio/workspace/useWorkspaceSession.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { initialPlace, memoryStorage } from "./storageFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { createSoundDocument } from "../../src/sound/document.ts";
import { buildView } from "../../src/view/view.ts";
import { soundProjectChanges } from "../src/studio/sound/soundEdits.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import {
  loadAuthoredGameWithHistoryLifetime,
  saveAuthoredGameCapture,
} from "../src/project/gameStorage.ts";
/** A game with none of the parts these edits touch. */
const noParts = (): undefined => undefined;

installWebLocksFixture();
const records = installIndexedDbFixture();

function fakeSession(name: string, documents: Record<string, ProjectContent>) {
  const model = new ProjectModel({ documents, digest: sha256Hex });
  const current = model.capture();
  const listeners = new Set<() => void>();
  const draftListeners = new Set<() => void>();
  const staged: ProjectChange[] = [];
  const draftState = { error: "", conflict: false };
  const waitingEdits: ProjectChange[] = [];
  const closedTabEdits: ProjectChange[] = [];
  const drafts = {
    ready: Promise.resolve(),
    isReady: () => true,
    changes: () => staged.map((change) => ({ ...change })),
    status: () => ({
      ...draftState,
      pending: false,
      busy: false,
      canUndo: false,
      canRedo: false,
      waiting: waitingEdits.map(({ key }) => key),
      unknown: [],
      combined: [],
      overlapping: [],
    }),
    waiting: () => waitingEdits.map((change) => ({ ...change })),
    leftovers: () => closedTabEdits.map((change) => ({ ...change })),
    stage(changes: readonly ProjectChange[]) {
      staged.push(...changes);
      for (const listener of draftListeners) listener();
    },
    stageTransaction(changes: readonly ProjectChange[]) {
      staged.push(...changes);
      for (const listener of draftListeners) listener();
    },
    endTyping() {},
    flush: async () => {},
    clear: async () => {},
  };
  const owner = {
    runToken: name,
    closed: false,
    pendingChanges: false,
    pendingRestart: false,
    allowMissingRooms: false,
    model,
    capture: () => ({
      snapshot: current,
      save: { state: "saved", message: "" },
      history: undefined,
      pendingAdmission: false,
    }),
    workingSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeDrafts(listener: () => void) {
      draftListeners.add(listener);
      return () => draftListeners.delete(listener);
    },
    drafts: () => drafts,
    saveStatus: () => ({ state: "saved", message: "" }),
    flush: async () => {},
    discard: () => {},
    staged,
    draftState,
    waitingEdits,
    closedTabEdits,
    notifyDrafts() {
      for (const listener of draftListeners) listener();
    },
    listenerCount: () => listeners.size,
    draftListenerCount: () => draftListeners.size,
  };
  return owner as unknown as ProjectSession & {
    staged: typeof staged;
    draftState: typeof draftState;
    waitingEdits: typeof waitingEdits;
    closedTabEdits: typeof closedTabEdits;
    notifyDrafts(): void;
    listenerCount(): number;
    draftListenerCount(): number;
  };
}

function harness(
  first: ProjectSession,
  updateHooks: WorkspaceSessionHooks = {},
  engineHooks: Partial<EngineApi> = {},
) {
  let current: ProjectSession | null = first;
  const state = reactive({
    phase: "running",
    patchTick: 0,
    status: "ready",
    otherTab: false,
    modal: null,
    waitingForKey: false,
    recording: { active: false },
    historyView: { active: false },
  });
  const engine = {
    state,
    currentGame: () => undefined,
    roomMap: {
      currentRoom: computed(() => null),
      resources: computed(() => ({ scans: new Map(), shared: new Set(), picture: new Set() })),
      graph: computed(() => ({ nodes: [] })),
      analysisStatus: computed(() => "ready"),
    },
    getProjectSession: () => current,
    ...engineHooks,
  } as unknown as EngineApi;
  const editor = createWorkspaceEditor(engine);
  const scope = effectScope();
  const workspace = scope.run(() =>
    useWorkspaceSession({
      engine,
      editor,
      profile: () => PROFILES["2.936"],
      palette: computed(() => PC_APPEARANCE.palette),
      updateHooks,
    }),
  )!;
  return {
    engine,
    editor,
    scope,
    workspace,
    switchSession(next: ProjectSession | null, notify = true) {
      current = next;
      if (notify) state.patchTick++;
    },
  };
}

// Editing pauses when the draft store says another page wrote first. The wording of a save
// error decides nothing.
test("a refused save pauses editing by its typed status, whatever its words", async () => {
  const session = fakeSession("typed-conflict", { notes: "saved" });
  const h = harness(session);
  try {
    await nextTick();
    session.draftState.error = "Browser storage is full. Nothing changed in another tab.";
    session.notifyDrafts();
    await nextTick();
    assert.equal(h.workspace.writeConflict.value, false);
    assert.equal(h.workspace.editingPaused.value, false);
    assert.equal(h.editor.error.value, session.draftState.error);

    session.draftState.error = "This page fell behind. Reopen the game.";
    session.draftState.conflict = true;
    session.notifyDrafts();
    await nextTick();
    assert.equal(h.workspace.writeConflict.value, true);
    assert.equal(h.workspace.editingPaused.value, true);
  } finally {
    h.scope.stop();
  }
});

// A deleted part has no text to download. The download says in plain words which parts an
// unsaved edit deleted, so Discard after it never forgets that the creator deleted them.
test("Download unsaved edits names each part an unsaved edit deleted", async () => {
  const session = fakeSession("deleted-download", {
    "logic:1": "one",
    "logic:2": "two",
    "picture:2": "vis 3\nend\n",
    notes: "saved",
  });
  const h = harness(session);
  try {
    await nextTick();
    session.drafts().stage([{ key: "logic:2", content: null }]);
    session.waitingEdits.push({ key: "logic:1", content: null });
    session.closedTabEdits.push(
      { key: "picture:2", content: null },
      { key: "notes", content: "the closed tab's notes" },
    );
    session.notifyDrafts();
    await nextTick();
    const download = h.editor.unsavedEdits.value!();
    assert.equal(
      download["deleted-parts"],
      [
        "These parts were deleted in unsaved edits. The game still has them until you update it.",
        "",
        "LOGIC 2, deleted in this tab",
        "LOGIC 1, deleted in this tab and waiting for your choice",
        "PICTURE 2, deleted in a tab that is now closed",
        "",
      ].join("\n"),
    );
    assert.equal(download["notes-from-closed-tab"], "the closed tab's notes");
  } finally {
    h.scope.stop();
  }
});

// The download holds the creator's own text for a part that waits, never the game's version.
test("Download unsaved edits holds an edit that waits beside the game", async () => {
  const session = fakeSession("waiting-download", {
    "logic:1": "the game's version",
    notes: "saved",
  });
  const h = harness(session);
  try {
    await nextTick();
    session.waitingEdits.push({ key: "logic:1", content: "my edit" });
    session.notifyDrafts();
    await nextTick();
    assert.deepEqual(h.workspace.waitingEdits.value, ["logic:1"]);
    assert.deepEqual(h.editor.unsavedEdits.value!(), { "logic:1": "my edit" });
  } finally {
    h.scope.stop();
  }
});

test("art and the door that follows it are one change, and art moves alone while its LOGIC waits", async () => {
  const session = fakeSession("followed-art", { "logic:1": "door 1", "picture:1": "art 1" });
  const h = harness(session);
  const staged = () => session.staged.map(({ key, content }) => `${key} ${String(content)}`);
  try {
    await nextTick();
    h.workspace.editRoom("picture:1", 1, "door 2", {}, "art 2");
    const together = ["logic:1 door 2", "picture:1 art 2"];
    assert.deepEqual(staged(), together);
    // The same drawing later is an edit of its own: it leaves the LOGIC written since alone.
    h.workspace.edit("logic:1", "my own text");
    h.workspace.edit("picture:1", "art 3");
    h.workspace.edit("picture:1", "art 2");
    const later = ["logic:1 my own text", "picture:1 art 3", "picture:1 art 2"];
    assert.deepEqual(staged(), [...together, ...later]);

    session.staged.length = 0;
    session.waitingEdits.push({ key: "logic:1", content: "my edit" });
    session.notifyDrafts();
    await nextTick();
    h.workspace.editRoom("picture:1", 1, "door 4", {}, "art 4");
    assert.deepEqual(staged(), ["picture:1 art 4"]);
  } finally {
    h.scope.stop();
  }
});

test("session switches clear drafts, overlays and session subscriptions", async () => {
  const first = fakeSession("first", { notes: "saved" });
  const second = fakeSession("second", { notes: "saved" });
  const h = harness(first);
  await nextTick();
  assert.equal(h.workspace.session.value, first);
  h.workspace.edit("notes", "draft");
  assert.equal(h.workspace.optimistic.value["notes"], "draft");
  assert.equal(first.staged.length, 1);
  assert.equal(first.listenerCount(), 1);
  assert.equal(first.draftListenerCount(), 1);

  h.switchSession(second);
  await nextTick();
  await nextTick();

  assert.equal(h.workspace.session.value, second);
  assert.deepEqual(h.workspace.optimistic.value, {});
  assert.deepEqual(h.workspace.deletedParts.value, []);
  assert.equal(first.listenerCount(), 0);
  assert.equal(first.draftListenerCount(), 0);
  assert.equal(second.listenerCount(), 1);
  assert.equal(second.draftListenerCount(), 1);
});

test("Update can be pressed only while a game is there to update", async () => {
  const h = harness(fakeSession("first", { notes: "saved" }));
  await nextTick();
  assert.equal(typeof h.editor.update.value, "function");

  h.switchSession(null);
  await nextTick();
  await nextTick();
  assert.equal(h.editor.update.value, undefined);

  h.switchSession(fakeSession("second", { notes: "saved" }));
  await nextTick();
  await nextTick();
  assert.equal(typeof h.editor.update.value, "function");
});

const logicKey = "logic:1";
const originalLogic = "return;";

function openSession(
  projectId: string,
  runToken = projectId,
  currentLogic = originalLogic,
  options?: {
    current?: () => boolean;
    beforeWrite?: (keys: readonly string[]) => void | Promise<void>;
    data?: CachedGameData;
    saved?: (data: CachedGameData) => void;
  },
) {
  const documents = { "logic:0": originalLogic, [logicKey]: currentLogic };
  const admit = async () =>
    ({ status: "committed", expected: null, current: null, patchGeneration: 0 }) as const;
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  return openProjectSession({
    data: options?.data ?? {
      projectId: requireProjectId(projectId),
      title: projectId,
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
    },
    lifetime: "initial",
    saved(data, _lifetime, generation) {
      options?.saved?.({
        ...data,
        projectId: requireProjectId(projectId),
        authoredAt: "",
        generation,
      });
    },
    ...(options?.current ? { current: options.current } : {}),
    admission: { runToken, admit, reenter: admit },
    async write(request) {
      await options?.beforeWrite?.(request.documents.map(({ key }) => key));
      return {
        commitId: request.commitId,
        workspaceId: request.workspaceId,
        candidateHash: "a",
        documents: request.documents,
        saved: {
          ...request.expected!,
          generation: request.expected!.generation + 1,
          buildId: request.buildId,
        },
      };
    },
  });
}

async function saveDraft(owner: ProjectSession, content: string): Promise<void> {
  await owner.ready;
  await owner.stage([{ key: logicKey, content }]);
  await owner.drafts().flush();
  await owner.flush();
}

function blockDraftAction(owner: ProjectSession, key: "flush" | "clear" | "discard") {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<Error | undefined>();
  const store = owner.drafts();
  const original: () => Promise<unknown> = store[key].bind(store);
  const blocked = async () => {
    const result = await original();
    entered.resolve();
    const failure = await resume.promise;
    if (failure) throw failure;
    return result;
  };
  Object.assign(store, { [key]: blocked });
  return {
    async waitFor(operation: Promise<unknown>) {
      await Promise.race([
        entered.promise,
        operation.then(() => {
          assert.fail("The action finished before reaching the draft barrier.");
        }),
      ]);
    },
    release: (error?: Error) => resume.resolve(error),
  };
}

test("Update keeps a later LOGIC edit as a draft while saving the earlier change", async (t) => {
  const owner = openSession("workspace-continued-typing");
  const h = harness(owner);
  const applied = "// in the game\nreturn;";
  const next = "// still typing\nreturn;";
  const saving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    await saveDraft(owner, applied);
    const flush = owner.flush.bind(owner);
    t.mock.method(owner, "flush", async () => {
      if (owner.model.capture().read(logicKey)?.content === applied) {
        saving.resolve();
        await resume.promise;
      }
      await flush();
    });
    const operation = h.editor.update.value!(false);
    try {
      await Promise.race([
        saving.promise,
        operation.then(() => assert.fail("Update did not reach the game save.")),
      ]);
      h.workspace.edit(logicKey, next);
    } finally {
      resume.resolve();
      await operation;
    }
    await owner.drafts().flush();
    assert.equal(owner.model.capture().read(logicKey)?.content, applied);
    assert.equal(owner.workingSnapshot().read(logicKey)?.content, next);
    assert.equal(h.workspace.content(logicKey), next);
    assert.equal(h.editor.save.value, "Draft saved");
    h.scope.stop();
    owner.dispose();
    const reopened = openSession("workspace-continued-typing", "reopened", applied);
    try {
      await reopened.ready;
      await reopened.drafts().ready;
      assert.equal(reopened.workingSnapshot().read(logicKey)?.content, next);
    } finally {
      reopened.dispose();
    }
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

function mountParts(h: ReturnType<typeof harness>) {
  const host = new EventTarget();
  Object.defineProperty(globalThis, "window", { value: host, configurable: true });
  const parts = createApp({}).runWithContext(() =>
    h.scope.run(() =>
      useWorkspaceParts({
        creating: () => true,
        engine: h.engine,
        editor: h.editor,
        project: h.workspace,
        workspace: createCreateWorkspace({ panelDock: () => undefined }),
        profile: () => PROFILES["2.936"],
      }),
    )!,
  );
  h.scope.run(() => onScopeDispose(() => Reflect.deleteProperty(globalThis, "window")));
  return parts;
}

test("an open Add form reads the text as it is now, and a closed one costs nothing while typing", async (t) => {
  const owner = openSession("workspace-guided-preview");
  const h = harness(owner);
  try {
    await owner.ready;
    await owner.drafts().ready;
    const parts = mountParts(h);
    h.editor.open(logicKey);
    const shown = () => parts.guidedSnapshot.value?.read(logicKey)?.content;
    shown();
    const taken = t.mock.method(owner, "workingSnapshot");
    h.workspace.edit(logicKey, "/return;");
    shown();
    const typing = taken.mock.callCount();
    h.workspace.edit(logicKey, "//return;");
    shown();
    assert.equal(taken.mock.callCount(), typing);

    parts.guidedKind.value = "response";
    assert.equal(shown(), "//return;");
    h.workspace.edit(logicKey, "// A comment.\nreturn;");
    assert.equal(shown(), "// A comment.\nreturn;");
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

// Undo pressed while an Update is still saving used to do nothing. It waits for that Update and
// then runs, so the press undoes the Update the creator was watching.
for (const presses of [1, 2])
  test(`Undo pressed ${presses === 1 ? "once" : "twice"} while an Update saves waits for it, then runs ${presses === 1 ? "once" : "twice"}`, async () => {
    const owner = openSession(`workspace-undo-during-update-${presses}`);
    const h = harness(owner);
    const first = "// first\nreturn;";
    const second = "// second\nreturn;";
    try {
      await saveDraft(owner, first);
      await h.editor.update.value!(false);
      assert.equal(owner.model.capture().read(logicKey)?.content, first);
      await saveDraft(owner, second);
      const gate = blockDraftAction(owner, "flush");
      const update = h.editor.update.value!(false);
      const steps: Promise<void>[] = [];
      try {
        await gate.waitFor(update);
        for (let press = 0; press < presses; press++) steps.push(h.editor.step("undo"));
        await nextTick();
        // Nothing is undone before the Update has finished.
        assert.equal(owner.model.capture().read(logicKey)?.content, first);
        assert.equal(owner.workingSnapshot().read(logicKey)?.content, second);
      } finally {
        gate.release();
        await update;
        await Promise.all(steps);
      }
      assert.equal(h.editor.error.value, "");
      assert.equal(h.editor.busy.value, false);
      assert.equal(
        owner.model.capture().read(logicKey)?.content,
        presses === 1 ? first : originalLogic,
      );
      // The Update itself happened: Redo leads back to it.
      for (let press = 0; press < presses; press++) await h.editor.step("redo");
      assert.equal(owner.model.capture().read(logicKey)?.content, second);
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });

// The toolbar's Undo and Redo can be pressed exactly while a press would wait for the running
// Update. During any other action a press would do nothing, so they stay disabled.
test("a press of Undo waits only while an Update runs, and the toolbar is told so", async () => {
  const owner = openSession("workspace-undo-waits-flag");
  const h = harness(owner);
  try {
    await saveDraft(owner, "// first\nreturn;");
    assert.equal(h.editor.stepsWait.value, false);
    const saving = blockDraftAction(owner, "flush");
    const update = h.editor.update.value!(false);
    await saving.waitFor(update);
    assert.equal(h.editor.busy.value, true);
    assert.equal(h.editor.stepsWait.value, true);
    saving.release();
    await update;
    assert.equal(h.editor.busy.value, false);
    assert.equal(h.editor.stepsWait.value, false);

    await saveDraft(owner, "// second\nreturn;");
    const clearing = blockDraftAction(owner, "discard");
    const discard = h.editor.discardDrafts.value!();
    await clearing.waitFor(discard);
    assert.equal(h.editor.busy.value, true);
    assert.equal(h.editor.stepsWait.value, false);
    clearing.release();
    await discard;
    assert.equal(h.editor.stepsWait.value, false);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("Discard changes acts at once, and asks only where Undo could not bring the edits back", async () => {
  const owner = openSession("workspace-discard-at-once");
  const h = harness(owner);
  const mine = "// mine\nreturn;";
  try {
    await saveDraft(owner, mine);
    await h.editor.discardDrafts.value!();
    assert.equal(h.editor.discardAsked.value, false);
    assert.equal(h.editor.changeCount.value, 0);
    assert.equal(h.editor.updateResult.value, "Changes discarded");
    assert.equal(h.workspace.content(logicKey), originalLogic);
    await h.editor.step("undo");
    assert.equal(h.editor.changeCount.value, 1);
    assert.equal(h.editor.updateResult.value, "");
    assert.equal(h.workspace.content(logicKey), mine);
    await h.editor.step("redo");
    assert.equal(h.workspace.content(logicKey), originalLogic);

    await saveDraft(owner, mine);
    owner.drafts().discard = async () => false;
    await h.editor.discardDrafts.value!();
    assert.equal(h.editor.discardAsked.value, true);
    assert.equal(h.workspace.content(logicKey), mine);
    await h.editor.discardDrafts.value!(true);
    assert.equal(h.workspace.content(logicKey), originalLogic);
    assert.equal(h.editor.updateResult.value, "", "no Undo beside it");
    await saveDraft(owner, mine);

    // A menu that was open when an Update began discards nothing.
    const saving = blockDraftAction(owner, "flush");
    const update = h.editor.update.value!(false);
    await saving.waitFor(update);
    await h.editor.discardDrafts.value!(true);
    assert.equal(owner.workingSnapshot().read(logicKey)?.content, mine);
    saving.release();
    await update;
    assert.equal(owner.model.capture().read(logicKey)?.content, mine);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("Undo pressed while an Update fails undoes nothing else, and the failure shows", async () => {
  const owner = openSession("workspace-undo-during-failed-update");
  const h = harness(owner);
  const first = "// first\nreturn;";
  const second = "// second\nreturn;";
  try {
    await saveDraft(owner, first);
    await h.editor.update.value!(false);
    await saveDraft(owner, second);
    const gate = blockDraftAction(owner, "flush");
    const update = h.editor.update.value!(false);
    let step: Promise<void> | undefined;
    try {
      await gate.waitFor(update);
      step = h.editor.step("undo");
    } finally {
      gate.release(new Error("Storage refused the write"));
      await update;
      await step;
    }
    assert.equal(h.editor.busy.value, false);
    assert.match(h.editor.error.value, /Storage refused the write/);
    // The earlier Update stays in the game, and the edit that did not reach it stays unsaved.
    assert.equal(owner.model.capture().read(logicKey)?.content, first);
    assert.equal(owner.workingSnapshot().read(logicKey)?.content, second);
    // A later Undo is an ordinary one again.
    await h.editor.step("undo");
    assert.equal(owner.workingSnapshot().read(logicKey)?.content, first);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("a second delete cannot enter the same flush and apply the part twice", async (t) => {
  const owner = openSession("workspace-delete-part");
  const h = harness(owner);
  try {
    await owner.ready;
    await owner.drafts().ready;
    await owner.update([{ key: "picture:1", content: "end\n" }]);
    const parts = mountParts(h);
    const store = owner.drafts();
    const stage = t.mock.method(store, "stageTransaction");
    const gate = blockDraftAction(owner, "flush");
    const operation = parts.deletePart("picture:1");
    try {
      await gate.waitFor(operation);
      assert.equal(h.editor.busy.value, true);
      await parts.deletePart("picture:1");
    } finally {
      gate.release();
      await operation;
    }
    assert.equal(stage.mock.callCount(), 1);
    assert.equal(owner.workingSnapshot().read("picture:1"), undefined);
    assert.equal(h.editor.busy.value, false);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

/** A game with a room that shows a picture, a second room and a song, each in the running game. */
async function gameToDeleteFrom(projectId: string) {
  const owner = openSession(projectId);
  await owner.ready;
  await owner.drafts().ready;
  const room = (title: string) => ({ title, description: "", exits: {} });
  const world = JSON.stringify({
    rooms: { "1": room("Home"), "2": room("Lake"), "3": room("Cave") },
    facts: {},
    quests: {},
  });
  const tests = JSON.stringify({
    format: "monotio.agi.tests.v2",
    tests: [{ name: "Swim", room: 2, steps: [] }],
  });
  const cue = createSoundDocument().encode();
  const outcome = await owner.update([
    { key: logicKey, content: "load.pic(1); draw.pic(1); return;" },
    { key: "logic:2", content: "return;" },
    { key: "logic:3", content: "return;" },
    { key: "picture:1", content: "vis 1\nend\n" },
    { key: "world", content: world },
    { key: "tests", content: tests },
    ...soundProjectChanges("sound:1", cue, 90),
  ]);
  assert.equal(outcome.status, "committed", JSON.stringify(outcome));
  return { owner, world, tests, cue };
}

// Undo returns the game's version after a reload, so only edits that the game lacks need a question.
for (const { name, key, room, edits } of [
  { name: "a picture", key: "picture:1", edits: () => [["picture:1", "vis 4\nend\n"]] },
  { name: "an unused picture", key: "picture:2", edits: () => [["picture:2", "vis 4\nend\n"]] },
  {
    name: "a picture while another LOGIC is unfinished",
    key: "picture:1",
    edits: () => [
      ["picture:1", "vis 4\nend\n"],
      ["logic:2", "if ("],
    ],
  },
  {
    name: "a room's code",
    key: "logic:2",
    room: 2,
    edits: () => [["logic:2", "// Swim\nreturn;"]],
  },
  {
    name: "a room's name",
    key: "logic:2",
    room: 2,
    edits: ({ world }) => [["world", world.replace("Lake", "Sea")]],
  },
  {
    name: "a room's test",
    key: "logic:2",
    room: 2,
    edits: ({ tests }) => [["tests", tests.replace("Swim", "Dive")]],
  },
  {
    name: "a song's tempo",
    key: "sound:1",
    edits: ({ cue }) =>
      soundProjectChanges("sound:1", cue, 150)
        .filter(({ key }) => key === "music")
        .map(({ key, content }) => [key, String(content)]),
  },
] satisfies {
  name: string;
  key: string;
  room?: number;
  edits: (game: { world: string; tests: string; cue: Uint8Array }) => string[][];
}[])
  test(`a deletion asks first when it holds unsaved edits: ${name}`, async () => {
    const { owner, ...game } = await gameToDeleteFrom(
      `workspace-delete-unsaved-${name.replaceAll(/\W/g, "-")}`,
    );
    const h = harness(owner);
    try {
      const parts = mountParts(h);
      await owner.stage(edits(game).map(([key, content]) => ({ key: key!, content: content! })));
      await nextTick();
      const before = owner.workingSnapshot().documents();
      await parts.deletePart(key, room);
      assert.equal(h.editor.error.value, "");
      assert.deepEqual(parts.removalQuestion.value, { key, room });
      assert.deepEqual(owner.workingSnapshot().documents(), before);
      await parts.deletePart(key, room, true);
      assert.equal(parts.removalQuestion.value, undefined);
      assert.equal(owner.workingSnapshot().read(key), undefined);
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });

test("a deletion without unsaved edits of its own never asks, whatever else is unsaved", async () => {
  const { owner, world } = await gameToDeleteFrom("workspace-delete-saved");
  const h = harness(owner);
  try {
    const parts = mountParts(h);
    // Another room has a new name and unfinished code, and each deletion leaves an unsaved change.
    await owner.stage([
      { key: "world", content: world.replace("Cave", "Grotto") },
      { key: "logic:3", content: "if (" },
    ]);
    await nextTick();
    for (const [key, room] of [
      ["logic:2", 2],
      ["picture:1"],
      ["sound:1"],
      ["logic:1", 1],
    ] as const) {
      await parts.deletePart(key, room);
      assert.equal(h.editor.error.value, "");
      assert.equal(parts.removalQuestion.value, undefined, key);
      assert.equal(owner.workingSnapshot().read(key), undefined, key);
    }
    await parts.deletePart("logic:3", 3);
    assert.deepEqual(parts.removalQuestion.value, { key: "logic:3", room: 3 });
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

/** A game where Add and Delete work as in Create. */
async function gameToAddTo(projectId: string) {
  const { owner } = await gameToDeleteFrom(projectId);
  const h = harness(owner, {}, { submitProjectEdit: ({ changes }) => owner.stage(changes) });
  return { owner, h, parts: mountParts(h) };
}
const ADDED = [
  { group: "PICTURES", key: "picture:2", edited: "vis 4\nend\n" },
  {
    group: "VIEWS",
    key: "view:1",
    edited: buildView({
      loops: [
        { cels: [{ width: 1, height: 1, transparentColor: 15, pixels: new Uint8Array([4]) }] },
      ],
    }),
  },
  { group: "SOUNDS", key: "sound:2", edited: createSoundDocument().encode() },
  { group: "SHARED LOGIC", key: "logic:4", edited: "// Mine\nreturn;\n" },
  { group: "ROOMS", key: "logic:4", room: 4, edited: "// Mine\nreturn;\n" },
];
for (const { group, key, room, edited } of ADDED)
  test(`a part that Add just made goes without a question, and asks once it was edited: ${group}`, async () => {
    const { owner, h, parts } = await gameToAddTo(
      `workspace-delete-added-${group.replace(" ", "-")}`,
    );
    try {
      await parts.add(group);
      assert.ok(owner.workingSnapshot().read(key), h.editor.error.value);
      await parts.deletePart(key, room);
      assert.equal(parts.removalQuestion.value, undefined);
      assert.equal(owner.workingSnapshot().read(key), undefined);

      await parts.add(group);
      h.workspace.edit(key, edited);
      await parts.deletePart(key, room);
      assert.deepEqual(parts.removalQuestion.value, { key, room });
      assert.ok(owner.workingSnapshot().read(key));
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });

test("a new room asks before its deletion once it has a name of its own, and never takes its picture", async () => {
  const { owner, h, parts } = await gameToAddTo("workspace-delete-added-named");
  try {
    const picture = "vis 4\nend\n";
    // Enter on the suggested name keeps it.
    await parts.add("ROOMS");
    parts.renameRoom(4, "Room 4");
    h.workspace.edit("picture:4", picture);
    await parts.deletePart("logic:4", 4);
    assert.equal(parts.removalQuestion.value, undefined);
    assert.equal(owner.workingSnapshot().read("logic:4"), undefined);
    assert.equal(owner.workingSnapshot().read("picture:4")?.content, picture);

    await parts.add("ROOMS");
    parts.renameRoom(4, "Lagoon");
    await parts.deletePart("logic:4", 4);
    assert.deepEqual(parts.removalQuestion.value, { key: "logic:4", room: 4 });
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("adding art uses the first free slot and holds busy until the editor module loads", async () => {
  const owner = openSession("workspace-add-art");
  const h = harness(owner);
  try {
    await owner.ready;
    await owner.drafts().ready;
    const parts = mountParts(h);
    const first = parts.add("VIEWS");
    assert.equal(h.editor.busy.value, true);
    await parts.add("VIEWS");
    await first;
    assert.equal(h.editor.busy.value, false);
    assert.equal(h.editor.selected.value, "view:1");
    assert.equal(owner.workingSnapshot().read("view:2"), undefined);
    await parts.add("VIEWS");
    await parts.add("PICTURES");
    assert.deepEqual(h.editor.tabs.value, ["view:1", "view:2", "picture:1"]);
    assert.ok(owner.workingSnapshot().read("picture:1"));
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("late guided actions leave the new game's notice and busy state alone", async () => {
  const owner = openSession("workspace-guided-old");
  const replacement = openSession("workspace-guided-new");
  const h = harness(owner);
  try {
    await saveDraft(owner, "// first\nreturn;");
    await saveDraft(replacement, "// second\nreturn;");
    const parts = mountParts(h);
    const before = blockDraftAction(owner, "flush");
    const after = blockDraftAction(replacement, "flush");
    const oldAction = parts.guidedAction({ kind: "add-room", title: "Old room" });
    try {
      await before.waitFor(oldAction);
      h.switchSession(replacement);
      await nextTick();
      const newAction = h.workspace.nameVersion("New");
      try {
        await after.waitFor(newAction);
        h.editor.error.value = "Current notice";
        before.release();
        await oldAction;
        assert.equal(h.editor.error.value, "Current notice");
        assert.equal(h.editor.busy.value, true);
      } finally {
        after.release();
        await newAction;
      }
    } finally {
      before.release();
      await oldAction;
    }
  } finally {
    h.scope.stop();
    owner.dispose();
    replacement.dispose();
  }
});

test("naming a version writes to the game that started the action", async () => {
  const owner = openSession("workspace-name-control");
  const h = harness(owner);
  try {
    await saveDraft(owner, "// control\nreturn;");
    assert.equal(await h.workspace.nameVersion("Keep this version"), true);
    assert.ok(owner.capture().history.tags["Keep this version"]);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

for (const action of ["name", "update", "discard"] as const) {
  test(`a pending ${action} leaves a reopened game and its saved draft alone`, async () => {
    const projectId = `workspace-reopen-${action}`;
    const first = openSession(projectId);
    const h = harness(first);
    const replacementDraft = "// replacement\nreturn;";
    let second: ProjectSession | undefined;
    try {
      await saveDraft(first, "// first\nreturn;");
      const gate = blockDraftAction(first, action === "discard" ? "clear" : "flush");
      const operation =
        action === "name"
          ? h.workspace.nameVersion("First only")
          : action === "update"
            ? h.editor.update.value!(false)
            : h.editor.discard.value!();
      const settled = Promise.allSettled([operation]);
      try {
        await gate.waitFor(operation);
        first.dispose();
        h.switchSession(null);
        await nextTick();
        second = openSession(projectId, "replacement");
        await saveDraft(second, replacementDraft);
        h.switchSession(second);
        await nextTick();
        assert.equal(h.workspace.session.value, second);
      } finally {
        gate.release();
        await settled;
      }
      assert.equal(second.closed, false);
      assert.deepEqual(second.capture().history.tags, {});
      assert.equal(second.model.capture().read(logicKey)?.content, originalLogic);
      assert.equal(second.workingSnapshot().read(logicKey)?.content, replacementDraft);
      assert.equal(h.workspace.optimistic.value[logicKey], replacementDraft);
      assert.equal(h.editor.error.value, "");
      second.dispose();
      const reopened = openSession(projectId, "verify-storage");
      try {
        await reopened.drafts().ready;
        assert.equal(reopened.workingSnapshot().read(logicKey)?.content, replacementDraft);
      } finally {
        reopened.dispose();
      }
    } finally {
      h.scope.stop();
      if (!first.closed) first.dispose();
      if (second && !second.closed) second.dispose();
    }
  });
}

test("a write flush refuses a replacement before the workspace watcher sees it", async () => {
  const first = openSession("workspace-flush-before-watch");
  const second = openSession("workspace-flush-replacement");
  const h = harness(first);
  try {
    await saveDraft(first, "// first\nreturn;");
    const gate = blockDraftAction(first, "flush");
    const operation = h.workspace.flushWriteBuffers();
    const refused = assert.rejects(operation, /game changed/i);
    try {
      await gate.waitFor(operation);
      h.switchSession(second, false);
      assert.equal(h.workspace.session.value, first);
    } finally {
      gate.release();
      await refused;
    }
  } finally {
    h.scope.stop();
    first.dispose();
    second.dispose();
  }
});

test("a pending flush cannot resume after the same live game reconnects", async () => {
  const owner = openSession("workspace-reconnect-flush");
  const h = harness(owner);
  try {
    await saveDraft(owner, "// first connection\nreturn;");
    const gate = blockDraftAction(owner, "flush");
    const operation = h.workspace.flushWriteBuffers();
    const refused = assert.rejects(operation, /game changed/i);
    try {
      await gate.waitFor(operation);
      h.switchSession(null);
      await nextTick();
      assert.equal(h.workspace.session.value, null);
      assert.equal(await h.workspace.nameVersion("Between games"), false);
      h.switchSession(owner);
      await nextTick();
      assert.equal(h.workspace.session.value, owner);
      assert.equal(owner.closed, false);
    } finally {
      gate.release();
      await refused;
    }
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

for (const [label, action] of [
  ["Exit", "flush"],
  ["Discard and exit", "discard"],
] as const) {
  test(`${label} can leave a removed game while its edits are available to download`, async (t) => {
    let removed = false;
    const owner = openSession(`workspace-removed-${action}`, undefined, undefined, {
      current: () => !removed,
    });
    const replacement = openSession(`workspace-removed-${action}-replacement`);
    const h = harness(owner);
    const draft = "// download before leaving\nreturn;";
    try {
      await saveDraft(owner, draft);
      removed = true;
      owner.stopWrites("removed");
      assert.equal(h.workspace.session.value, owner);
      assert.equal(owner.closed, true);
      assert.equal(owner.saveStatus().state, "conflict");
      const flush = t.mock.method(owner, "flush");
      const clear = t.mock.method(owner.drafts(), "clear");
      const discard = t.mock.method(owner, "discard");
      await h.editor[action].value!();
      assert.equal(flush.mock.callCount(), 0);
      assert.equal(clear.mock.callCount(), 0);
      assert.equal(discard.mock.callCount(), 0);
      assert.equal(h.editor.unsavedEdits.value!()[logicKey], draft);

      h.switchSession(replacement, false);
      await assert.rejects(h.editor[action].value!(), /game changed/i);
    } finally {
      h.scope.stop();
      owner.dispose();
      replacement.dispose();
    }
  });
}

test("an earlier Update failure leaves the replacement Update busy and its notice intact", async () => {
  const first = openSession("workspace-old-update");
  const second = openSession("workspace-current-update");
  const h = harness(first);
  try {
    await saveDraft(first, "// first\nreturn;");
    await saveDraft(second, "// second\nreturn;");
    const oldGate = blockDraftAction(first, "flush");
    const currentGate = blockDraftAction(second, "flush");
    const oldUpdate = h.editor.update.value!(false);
    let currentUpdate: Promise<void> | undefined;
    try {
      await oldGate.waitFor(oldUpdate);
      h.switchSession(second);
      await nextTick();
      currentUpdate = h.editor.update.value!(false);
      await currentGate.waitFor(currentUpdate);
      h.editor.error.value = "Current game's notice";
      oldGate.release(new Error("Earlier game's failed write"));
      await oldUpdate;
      assert.equal(h.editor.busy.value, true);
      assert.equal(h.editor.error.value, "Current game's notice");
    } finally {
      oldGate.release();
      currentGate.release();
      await Promise.all([oldUpdate, currentUpdate]);
    }
    assert.equal(h.editor.busy.value, false);
    assert.equal(second.model.capture().read(logicKey)?.content, "// second\nreturn;");
  } finally {
    h.scope.stop();
    first.dispose();
    second.dispose();
  }
});

test("a failed retry in the current game keeps the write error visible", async () => {
  const owner = openSession("workspace-current-retry");
  const h = harness(owner);
  try {
    await saveDraft(owner, "// retry\nreturn;");
    const gate = blockDraftAction(owner, "flush");
    const operation = h.editor.retry.value!();
    const failure = new Error("The disk write failed");
    const refused = assert.rejects(operation, failure);
    try {
      await gate.waitFor(operation);
    } finally {
      gate.release(failure);
      await refused;
    }
    assert.equal(h.editor.error.value, failure.message);
    assert.equal(h.editor.save.value, "Could not save. Retry");
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("disposing a workspace during a save leaves the editor free for its next owner", async () => {
  const first = openSession("workspace-dispose-update");
  const h = harness(first);
  try {
    await saveDraft(first, "// first\nreturn;");
    const gate = blockDraftAction(first, "flush");
    const operation = h.editor.update.value!(false);
    try {
      await gate.waitFor(operation);
      h.scope.stop();
      assert.equal(h.editor.busy.value, false);
      h.editor.error.value = "Next workspace";
    } finally {
      gate.release(new Error("Late failed write"));
      await operation;
    }
    assert.equal(h.editor.error.value, "Next workspace");
  } finally {
    h.scope.stop();
    first.dispose();
  }
});

test("a failed launch pause clears busy and reports the error in the current game", async () => {
  const owner = openSession("workspace-launch-pause-failure");
  const failure = new Error("Could not pause the game");
  const h = harness(
    owner,
    {},
    {
      pauseEngine: () => {
        throw failure;
      },
      acquireRuntimePauseLease: async () => {
        throw failure;
      },
    },
  );
  try {
    await saveDraft(owner, "// first\nreturn;");
    await h.editor.update.value!(true);
    assert.equal(h.editor.busy.value, false);
    assert.equal(h.editor.error.value, failure.message);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

// The debugger only links a code line to the running game. Its files can be missing without a
// network or after a release, and the game is updated all the same.
for (const asked of ["by Problems", "by a breakpoint from an earlier visit"] as const)
  test(`Update changes the game when the debugger did not load, asked for ${asked}`, async (t) => {
    const projectId = `workspace-no-debugger-${asked.replaceAll(" ", "-")}`;
    const owner = openSession(projectId);
    const updateHooks: WorkspaceSessionHooks = {};
    let requests = 0;
    const saved = JSON.stringify({
      breakpoints: [{ id: "first", logic: 1, line: 1, mode: "statement", enabled: true }],
    });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) =>
          asked !== "by Problems" && key === `monotio_agi.workspaceBreakpoints.${projectId}`
            ? saved
            : null,
        setItem() {},
      },
    });
    const h = harness(owner, updateHooks, {
      currentGame: () => ({ projectId: requireProjectId(projectId) }) as never,
      acquireRuntimePauseLease: async () => ({ release() {} }) as never,
      loadExecutionDebug: async () => {
        requests++;
        throw new TypeError("Failed to fetch dynamically imported module");
      },
    });
    t.after(() => {
      h.scope.stop();
      owner.dispose();
      Reflect.deleteProperty(globalThis, "localStorage");
    });
    const debug = h.scope.run(() =>
      useWorkspaceDebug({
        creating: () => true,
        engine: h.engine,
        editor: h.editor,
        snapshot: h.workspace.snapshot,
        profile: () => "2.936",
      }),
    )!;
    updateHooks.armRun = debug.armRun;
    const edited = "// edited\nreturn;";
    await saveDraft(owner, edited);
    if (asked === "by Problems") h.editor.open("problems");
    await nextTick();
    await h.editor.update.value!(true, "beginning");
    assert.ok(requests > 0, "the debugger was asked for");
    assert.equal(h.editor.error.value, "");
    assert.equal(owner.model.capture().read(logicKey)?.content, edited);
  });

function renumberHarness(owner: ProjectSession) {
  const h = harness(owner);
  const opened: string[] = [];
  const numbering = h.scope.run(() =>
    useWorkspaceRenumber({
      engine: h.engine,
      editor: h.editor,
      project: h.workspace,
      parts: {
        openPart: (key) => {
          opened.push(key);
          h.editor.open(key);
        },
        roomName: (room) => `Room ${room}`,
      },
    }),
  )!;
  h.editor.open(logicKey);
  return { ...h, numbering, opened };
}

const renumberedKey = "logic:7";

function renumberPlan(owner: ProjectSession) {
  const plan = prepareProjectRenumber({
    key: logicKey,
    number: 7,
    documents: owner.workingSnapshot().documents(),
    profile: PROFILES["2.936"],
  });
  assert.ok(plan.ok);
  return plan;
}

test("Change number stays closed while another tab owns play", () => {
  const owner = openSession("workspace-renumber-paused-entry");
  const h = renumberHarness(owner);
  try {
    h.engine.state.otherTab = true;
    h.numbering.changeNumber();
    assert.equal(h.numbering.numberDialog.value, false);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

for (const pause of ["before submission", "during the flush"] as const) {
  test(`Change number preserves the draft when another tab takes play ${pause}`, async () => {
    const owner = openSession(`workspace-renumber-paused-${pause.replaceAll(" ", "-")}`);
    const h = renumberHarness(owner);
    const draft = "// move this\nreturn;";
    try {
      await saveDraft(owner, draft);
      h.numbering.changeNumber();
      const plan = renumberPlan(owner);
      if (pause === "before submission") h.engine.state.otherTab = true;
      const gate = pause === "during the flush" ? blockDraftAction(owner, "flush") : undefined;
      const operation = h.numbering.applyNumber(plan);
      try {
        if (gate) {
          await gate.waitFor(operation);
          h.engine.state.otherTab = true;
        }
      } finally {
        gate?.release();
        await operation;
      }
      assert.equal(h.numbering.numberDialog.value, true);
      assert.deepEqual(h.editor.tabs.value, [logicKey]);
      assert.equal(owner.model.capture().read(logicKey)?.content, originalLogic);
      assert.equal(owner.workingSnapshot().read(logicKey)?.content, draft);
      assert.equal(owner.workingSnapshot().read(renumberedKey), undefined);
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });
}

test("Retry saves an accepted number change, clears the applied draft and opens the moved tab", async (t) => {
  let rejectMove = true;
  const owner = openSession("workspace-renumber-retry", undefined, undefined, {
    beforeWrite(keys) {
      if (rejectMove && keys.includes(renumberedKey)) throw new Error("Project write failed");
    },
  });
  const h = renumberHarness(owner);
  const draft = "// move this\nreturn;";
  try {
    await saveDraft(owner, draft);
    const update = t.mock.method(owner, "update");
    const clear = t.mock.method(owner.drafts(), "clear");
    const appliedVersion = owner.drafts().editVersion();
    h.numbering.changeNumber();
    await h.numbering.applyNumber(renumberPlan(owner));

    assert.equal(owner.saveStatus().state, "failed");
    assert.equal(owner.model.capture().read(renumberedKey)?.content, draft);
    assert.deepEqual(owner.drafts().changes(), [{ key: logicKey, content: draft }]);
    assert.deepEqual(h.editor.tabs.value, [logicKey]);
    assert.deepEqual(h.opened, []);
    await assert.rejects(h.editor.retry.value!(), /could not save/i);
    assert.deepEqual(owner.drafts().changes(), [{ key: logicKey, content: draft }]);
    assert.equal(h.numbering.numberDialog.value, false);
    assert.equal(h.editor.save.value, "Could not save. Retry");

    rejectMove = false;
    h.editor.open(renumberedKey);
    await h.editor.retry.value!();
    assert.equal(update.mock.callCount(), 1);
    assert.deepEqual(
      clear.mock.calls.map(({ arguments: args }) => args),
      [[appliedVersion, { from: logicKey, to: renumberedKey }]],
    );
    assert.equal(owner.saveStatus().state, "saved");
    assert.equal(owner.workingSnapshot().read(logicKey), undefined);
    assert.deepEqual(owner.drafts().changes(), []);
    assert.deepEqual(h.editor.tabs.value, [renumberedKey]);
    assert.deepEqual(h.editor.retained.value, [renumberedKey]);
    assert.equal(h.editor.selected.value, renumberedKey);
    assert.deepEqual(h.opened, [renumberedKey]);
    assert.equal(h.editor.error.value, "");
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("a renumber save moves a later draft to the new number and preserves an unrelated edit", async () => {
  const saving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const owner = openSession("workspace-renumber-continued-edit", undefined, undefined, {
    async beforeWrite(keys) {
      if (!keys.includes(renumberedKey)) return;
      saving.resolve();
      await resume.promise;
    },
  });
  const h = renumberHarness(owner);
  const applied = "// move this\nreturn;";
  const latest = "// keep typing\nreturn;";
  const notes = "Keep this note too.";
  try {
    await saveDraft(owner, applied);
    h.numbering.changeNumber();
    const operation = h.numbering.applyNumber(renumberPlan(owner));
    try {
      await Promise.race([
        saving.promise,
        operation.then(() => assert.fail("The number change did not reach the project write.")),
      ]);
      h.workspace.edit(logicKey, latest);
      h.workspace.edit("notes", notes);
    } finally {
      resume.resolve();
      await operation;
    }
    assert.equal(owner.model.capture().read(renumberedKey)?.content, applied);
    assert.equal(owner.workingSnapshot().read(logicKey), undefined);
    assert.equal(h.workspace.content(renumberedKey), latest);
    assert.equal(h.workspace.content("notes"), notes);

    await h.editor.update.value!(false);
    assert.equal(owner.model.capture().read(logicKey), undefined);
    assert.equal(owner.model.capture().read(renumberedKey)?.content, latest);
    assert.equal(owner.model.capture().read("notes")?.content, notes);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

for (const laterEdit of [false, true])
  test(`reopening after a committed Change number ${laterEdit ? "moves a later edit" : "retires the applied draft"}`, async () => {
    let saved: CachedGameData | undefined;
    const owner = openSession(`workspace-renumber-close-${laterEdit}`, undefined, undefined, {
      async beforeWrite(keys) {
        if (!laterEdit || !keys.includes(renumberedKey)) return;
        await owner.stage([{ key: logicKey, content: "// later edit\nreturn;" }]);
        await owner.drafts().flush();
      },
      saved(data) {
        if (!data.workspace?.documents.some(({ key }) => key === renumberedKey)) return;
        saved = structuredClone(data);
        owner.dispose();
      },
    });
    const h = renumberHarness(owner);
    try {
      await saveDraft(owner, "// applied edit\nreturn;");
      h.numbering.changeNumber();
      await h.numbering.applyNumber(renumberPlan(owner));
      assert.ok(saved, "the project write committed before closing");
      const reopened = openSession(saved.projectId, "reopened", undefined, { data: saved });
      try {
        await reopened.drafts().ready;
        assert.equal(reopened.workingSnapshot().read(logicKey), undefined);
        assert.equal(
          reopened.workingSnapshot().read(renumberedKey)?.content,
          laterEdit ? "// later edit\nreturn;" : "// applied edit\nreturn;",
        );
        assert.deepEqual(
          reopened.drafts().changes(),
          laterEdit ? [{ key: renumberedKey, content: "// later edit\nreturn;" }] : [],
        );
      } finally {
        reopened.dispose();
      }
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });

for (const fork of [false, true])
  test(`the stored ${fork ? "remix" : "project"} reopens a journaled edit at the committed resource number`, async (t) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: memoryStorage(),
    });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    });
    const projectId = requireProjectId(`workspace-saved-renumber-journal-${fork}`);
    const documents = { "logic:0": originalLogic, [logicKey]: originalLogic };
    const compiled = compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents,
      profileId: "2.936",
    });
    const initial = await saveAuthoredGameCapture(projectId, {
      title: "Number recovery",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
    });
    assert.ok(initial);
    const admit = async () => ({
      status: "committed" as const,
      expected: null,
      current: null,
      patchGeneration: 0,
    });
    const latest = "// latest edit\nreturn;";
    let savedProjectId = projectId;
    const owner = openProjectSession({
      ...initial,
      ...(fork
        ? { forkParent: { project: projectId, revision: compiled.build.identity.revision } }
        : {}),
      admission: { runToken: projectId, admit },
      forked(data) {
        savedProjectId = data.projectId;
      },
      saved(data) {
        if (!data.workspace?.documents.some(({ key }) => key === renumberedKey)) return;
        owner.drafts().stage([{ key: logicKey, content: latest }]);
        owner.dispose();
      },
    });
    const h = renumberHarness(owner);
    try {
      await saveDraft(owner, "// applied edit\nreturn;");
      h.numbering.changeNumber();
      await h.numbering.applyNumber(renumberPlan(owner));
      assert.ok(owner.closed, "the owner closed immediately after its durable save");
      assert.equal(savedProjectId !== projectId, fork);
      const saved = await loadAuthoredGameWithHistoryLifetime(savedProjectId);
      assert.ok(saved?.lifetime);
      const reopened = openProjectSession({
        data: saved.data,
        lifetime: saved.lifetime,
        admission: { runToken: "reopen-saved-renumber", admit },
      });
      const replacement = harness(reopened);
      try {
        await reopened.drafts().ready;
        assert.deepEqual(reopened.drafts().changes(), [{ key: renumberedKey, content: latest }]);
        await replacement.editor.update.value!(false);
        assert.equal(reopened.model.capture().read(logicKey), undefined);
        assert.equal(reopened.model.capture().read(renumberedKey)?.content, latest);
      } finally {
        replacement.scope.stop();
        reopened.dispose();
      }
    } finally {
      h.scope.stop();
      owner.dispose();
    }
  });

test("reopening after a refused project write keeps the original number and draft editable", async () => {
  const projectId = "workspace-close-refused-number";
  const owner = openSession(projectId, undefined, undefined, {
    beforeWrite(keys) {
      if (keys.includes(renumberedKey)) throw new Error("Project write failed");
    },
  });
  const h = renumberHarness(owner);
  const draft = "// applied edit\nreturn;";
  try {
    await saveDraft(owner, draft);
    h.numbering.changeNumber();
    await h.numbering.applyNumber(renumberPlan(owner));
    assert.equal(owner.saveStatus().state, "failed");
    owner.dispose();
    const reopened = openSession(projectId, "reopened");
    try {
      await reopened.drafts().ready;
      assert.equal(reopened.workingSnapshot().read(logicKey)?.content, draft);
      assert.equal(reopened.workingSnapshot().read(renumberedKey), undefined);
      await reopened.drafts().flush();
    } finally {
      reopened.dispose();
    }
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("Retry finishes renumber recovery after draft cleanup fails on reopen", async (t) => {
  const projectId = "workspace-retry-renumber-recovery";
  const later = "// edit recovered at the new number\nreturn;";
  const typed = "// keep typing at the new number\nreturn;";
  let saved: CachedGameData | undefined;
  const owner = openSession(projectId, undefined, undefined, {
    async beforeWrite(keys) {
      if (!keys.includes(renumberedKey)) return;
      owner.drafts().stage([{ key: logicKey, content: later }]);
      await owner.drafts().flush();
    },
    saved(data) {
      if (!data.workspace?.documents.some(({ key }) => key === renumberedKey)) return;
      saved = structuredClone(data);
    },
  });
  const h = renumberHarness(owner);
  try {
    await saveDraft(owner, "// applied edit\nreturn;");
    const remove = records.delete.bind(records);
    const refuse = t.mock.method(records, "delete", (key: IDBValidKey) => {
      if (key === `part-drafts/${projectId}/${logicKey}`) throw new Error("Draft cleanup failed");
      return remove(key);
    });
    h.numbering.changeNumber();
    await h.numbering.applyNumber(renumberPlan(owner));
    assert.equal(owner.saveStatus().state, "saved");
    assert.match(h.editor.error.value, /Draft cleanup failed/);
    assert.ok(saved);
    owner.dispose();
    const reopened = openSession(projectId, "reopened", undefined, { data: saved });
    const replacement = harness(reopened);
    try {
      await reopened.drafts().ready;
      assert.match(reopened.drafts().status().error, /Draft cleanup failed/);
      assert.equal(reopened.workingSnapshot().read(logicKey), undefined);
      assert.equal(replacement.workspace.content(renumberedKey), later);
      replacement.workspace.edit(renumberedKey, typed);
      refuse.mock.restore();
      await replacement.editor.retry.value!();
      assert.deepEqual(reopened.drafts().changes(), [{ key: renumberedKey, content: typed }]);
      assert.equal(reopened.drafts().status().error, "");
      assert.equal(records.has(`part-drafts/${projectId}/${logicKey}`), false);
      assert.equal(reopened.drafts().undo(), true);
      assert.equal(replacement.workspace.content(renumberedKey), later);
      assert.equal(reopened.drafts().redo(), true);
      assert.equal(replacement.workspace.content(renumberedKey), typed);
    } finally {
      replacement.scope.stop();
      reopened.dispose();
    }
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("a second tab cannot clean up the number change while the first tab still owns its drafts", async (t) => {
  const projectId = "workspace-renumber-second-tab";
  const saved = Promise.withResolvers<CachedGameData>();
  const cleanup = Promise.withResolvers<void>();
  const owner = openSession(projectId, undefined, undefined, {
    saved(data) {
      if (data.workspace?.documents.some(({ key }) => key === renumberedKey)) saved.resolve(data);
    },
  });
  const h = renumberHarness(owner);
  try {
    await saveDraft(owner, "// applied edit\nreturn;");
    const original = owner.drafts().clear;
    t.mock.method(owner.drafts(), "clear", async (...args: Parameters<typeof original>) => {
      await cleanup.promise;
      await original(...args);
    });
    h.numbering.changeNumber();
    const operation = h.numbering.applyNumber(renumberPlan(owner));
    try {
      const data = await Promise.race([
        saved.promise,
        operation.then(() => assert.fail("The number change did not reach the project write.")),
      ]);
      const second = openProjectDrafts({
        place: initialPlace,
        read: noParts,
        projectId,
        lifetime: "initial",
        currentImage: () => owner.model.capture().documentId,
        savedHistory: data.projectHistory!,
      });
      try {
        await second.ready;
        assert.deepEqual(second.changes(), []);
        await assert.rejects(second.flush(), /another tab/);
        assert.equal(records.has(`part-drafts/${projectId}/${logicKey}`), true);
      } finally {
        second.dispose();
      }
    } finally {
      cleanup.resolve();
      await operation;
    }
    assert.equal(h.editor.error.value, "");
    assert.deepEqual(owner.drafts().changes(), []);
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});

test("a finished renumber leaves the replacement game's tabs and new dialog alone", async () => {
  const first = openSession("workspace-old-renumber");
  const second = openSession("workspace-current-renumber");
  const h = renumberHarness(first);
  const { numbering, opened } = h;
  try {
    await saveDraft(first, "// first\nreturn;");
    await saveDraft(second, "// second\nreturn;");
    h.editor.selected.value = logicKey;
    h.editor.tabs.value = [logicKey];
    numbering.changeNumber();
    const plan = renumberPlan(first);
    const gate = blockDraftAction(first, "clear");
    const operation = numbering.applyNumber(plan);
    try {
      await gate.waitFor(operation);
      h.switchSession(second);
      await nextTick();
      numbering.changeNumber();
    } finally {
      gate.release();
      await operation;
    }
    assert.deepEqual(h.editor.tabs.value, [logicKey]);
    assert.deepEqual(opened, []);
    assert.equal(numbering.numberDialog.value, true);
    assert.equal(numbering.numberSnapshot.value?.read(logicKey)?.content, "// second\nreturn;");
  } finally {
    h.scope.stop();
    first.dispose();
    second.dispose();
  }
});

test("disposing the workspace scope clears editor ownership and session subscriptions", async () => {
  const first = fakeSession("first", { notes: "saved" });
  const h = harness(first);
  await nextTick();
  assert.equal(typeof h.editor.update.value, "function");
  assert.equal(first.listenerCount(), 1);

  h.scope.stop();

  assert.equal(first.listenerCount(), 0);
  assert.equal(first.draftListenerCount(), 0);
  assert.equal(h.editor.update.value, undefined);
  assert.equal(h.editor.flush.value, undefined);
  assert.equal(h.editor.discard.value, undefined);
  assert.equal(h.editor.retry.value, undefined);
  assert.equal(h.editor.unsavedEdits.value, undefined);
  assert.equal(h.editor.pendingChanges.value, false);
});

test("+ beside PICTURES, VIEWS and SOUNDS skips an imported unreadable slot and still reuses a deleted one", async () => {
  const damaged = createContainer();
  const base = compileProjectDocuments({
    files: Object.fromEntries(damaged.files),
    documents: {
      "logic:0": originalLogic,
      "logic:1": originalLogic,
      "picture:2": "end\n",
      "view:2": buildView({
        loops: [
          { cels: [{ width: 1, height: 1, transparentColor: 15, pixels: Uint8Array.of(15) }] },
        ],
      }),
      "sound:2": createSoundDocument({ profileId: "2.936" }).encode(),
    },
    profileId: "2.936",
  });
  const damagedFiles = Object.fromEntries(base.files());
  for (const dir of ["PICDIR", "VIEWDIR", "SNDDIR"]) {
    const bytes = new Uint8Array(damagedFiles[dir]!);
    // Directory slot 1 points to missing VOL.9, making it an indexed unreadable part.
    bytes.set([0x90, 0x00, 0x00], 3);
    damagedFiles[dir] = bytes;
  }
  const imported: CachedGameData = {
    projectId: requireProjectId("workspace-damaged-slot"),
    title: "Imported",
    authoredAt: "",
    files: damagedFiles,
    words: [],
  };
  const owner = openSession("workspace-damaged-slot", "workspace-damaged-slot", originalLogic, {
    data: imported,
  });
  const h = harness(owner);
  try {
    await owner.ready;
    await owner.drafts().ready;
    const parts = mountParts(h);
    for (const [group, kind] of [
      ["PICTURES", "picture"],
      ["VIEWS", "view"],
      ["SOUNDS", "sound"],
    ] as const) {
      await parts.add(group);
      assert.equal(h.editor.selected.value, `${kind}:3`, `${group} skips damaged slot 1`);
      // A committed readable part the creator deletes gives its number back, even before Update.
      owner.drafts().stage([{ key: `${kind}:2`, content: null }]);
      await parts.add(group);
      assert.equal(h.editor.selected.value, `${kind}:2`, `${group} reuses creator-deleted slot 2`);
    }
  } finally {
    h.scope.stop();
    owner.dispose();
  }
});
