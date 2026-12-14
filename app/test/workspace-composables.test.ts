import assert from "node:assert/strict";
import { test } from "node:test";
import { computed, effectScope, nextTick, reactive } from "vue";
import { ProjectModel } from "../../src/authoring/projectModel.ts";
import type { ProjectChange, ProjectContent } from "../../src/authoring/projectContent.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { sha256Hex } from "../../src/crypto.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import { useWorkspaceSession } from "../src/studio/workspace/useWorkspaceSession.ts";

function fakeSession(name: string, documents: Record<string, ProjectContent>) {
  const model = new ProjectModel({ documents, digest: sha256Hex });
  const current = model.capture();
  const listeners = new Set<() => void>();
  const draftListeners = new Set<() => void>();
  const staged: ProjectChange[] = [];
  const drafts = {
    ready: Promise.resolve(),
    changes: () => staged.map((change) => ({ ...change })),
    status: () => ({ error: "", pending: false, busy: false, canUndo: false, canRedo: false }),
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
    listenerCount: () => listeners.size,
    draftListenerCount: () => draftListeners.size,
  };
  return owner as unknown as ProjectSession & {
    staged: typeof staged;
    listenerCount(): number;
    draftListenerCount(): number;
  };
}

function harness(first: ProjectSession) {
  let current: ProjectSession | null = first;
  const state = reactive({
    phase: "running",
    patchTick: 0,
    status: "ready",
    otherTab: false,
    modal: null,
    waitingForKey: false,
  });
  const engine = {
    state,
    getProjectSession: () => current,
  } as unknown as EngineApi;
  const editor = createWorkspaceEditor(engine);
  const scope = effectScope();
  const workspace = scope.run(() =>
    useWorkspaceSession({
      engine,
      editor,
      profile: () => ({ id: "2.936" }) as never,
      palette: computed(() => PC_APPEARANCE.palette),
      updateHooks: {},
    }),
  )!;
  return {
    engine,
    editor,
    scope,
    workspace,
    switchSession(next: ProjectSession | null) {
      current = next;
      state.patchTick++;
    },
  };
}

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
