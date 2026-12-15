import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduler } from "node:timers/promises";
import { computed, createApp, effectScope, nextTick, reactive, shallowRef, watch } from "vue";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { traceImageChanges } from "../../src/creative/imageOperations.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import { observeProjectSaveJournals } from "../src/project/projectSaveJournal.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import { createCreateWorkspace } from "../src/shell/useCreateWorkspace.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { useWorkspaceLaunches } from "../src/studio/workspace/useWorkspaceLaunches.ts";
import { useWorkspaceParts } from "../src/studio/workspace/useWorkspaceParts.ts";
import { useWorkspaceSession } from "../src/studio/workspace/useWorkspaceSession.ts";
import { waitUntil } from "./async.ts";
import {
  installProjectLifecycleStorage,
  openLifecycleProject,
  storeLifecycleProject,
  submitLifecycleLogic,
} from "./projectLifecycleFixture.ts";

const { storage } = installProjectLifecycleStorage();
const profile = () => PROFILES["2.936"];
const pictureKey = "picture:1";
const logicKey = "logic:1";
const blankPicture = Uint8Array.of(255);

function mountWorkspace(first: ProjectSession) {
  let owner = first;
  const state = reactive({ phase: "running", patchTick: 0, status: "", otherTab: false });
  // The shell substitutes the live session on the next worker publication.
  const engine = {
    state,
    currentGame: () => undefined,
    currentCycle: computed(() => 0),
    roomMap: {
      currentRoom: computed(() => 1),
      resources: computed(() => ({ profile: profile(), scans: new Map(), shared: new Set() })),
      graph: computed(() => ({ nodes: [] })),
      analysisStatus: computed(() => "ready"),
    },
    readEngineState: async () => null,
    readObjects: async () => [],
    getProjectSession: () => owner,
  } as unknown as EngineApi;
  const scope = effectScope();
  const editor = createWorkspaceEditor(engine);
  const project = scope.run(() =>
    useWorkspaceSession({
      engine,
      editor,
      profile,
      palette: computed(() => PC_APPEARANCE.palette),
      updateHooks: {},
    }),
  )!;
  return {
    scope,
    editor,
    project,
    switchProject(next: ProjectSession) {
      owner = next;
      state.patchTick++;
    },
    mountLaunches() {
      createApp({}).runWithContext(() =>
        scope.run(() => {
          const creating = () => true;
          const parts = useWorkspaceParts({
            creating,
            engine,
            editor,
            project,
            workspace: createCreateWorkspace({ panelDock: () => undefined }),
            profile,
          });
          useWorkspaceLaunches({
            creating,
            engine,
            editor,
            project,
            parts,
            profile,
            debug: shallowRef(),
          });
        }),
      );
    },
  };
}

test("disposing a project session retires its recovery frame and retains the accepted edit", async (t) => {
  const id = await storeLifecycleProject("dispose-journal-frame");
  const frames = new Map<number, FrameRequestCallback>();
  let frame = 0;
  const priorRequest = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const priorCancel = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value(callback: FrameRequestCallback) {
      frames.set(++frame, callback);
      return frame;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => frames.delete(id),
  });
  t.after(() => {
    if (priorRequest) Object.defineProperty(globalThis, "requestAnimationFrame", priorRequest);
    else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    if (priorCancel) Object.defineProperty(globalThis, "cancelAnimationFrame", priorCancel);
    else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
  });
  const owner = await openLifecycleProject(id);
  const content = 'print("pending"); return;';
  try {
    assert.equal((await submitLifecycleLogic(owner, content)).status, "committed");
    assert.equal(frames.size, 1);
  } finally {
    owner.dispose();
  }
  assert.equal(frames.size, 0);
  assert.equal(observeProjectSaveJournals(storage, id).length, 1);
  const reopened = await openLifecycleProject(id);
  try {
    assert.equal(reopened.workingSnapshot().read("logic:0")?.content, content);
    assert.deepEqual(observeProjectSaveJournals(storage, id), []);
  } finally {
    reopened.dispose();
  }
});

test("disposing a project session cancels its fallback recovery task and retains the edit", async (t) => {
  assert.equal(typeof requestAnimationFrame, "undefined");
  const id = await storeLifecycleProject("dispose-journal-timeout");
  const owner = await openLifecycleProject(id);
  const content = 'print("pending"); return;';
  const schedule = globalThis.setTimeout;
  let scheduled = 0;
  let ran = 0;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, delay?: number) => {
    if (delay !== 0) return schedule(callback, delay);
    scheduled++;
    return schedule(() => {
      ran++;
      callback();
    }, delay);
  });
  try {
    assert.equal((await submitLifecycleLogic(owner, content)).status, "committed");
    assert.equal(scheduled, 1);
  } finally {
    owner.dispose();
  }
  await new Promise<void>((resolve) => schedule(resolve, 0));
  assert.equal(ran, 0, "the retired recovery task must not run");
  const reopened = await openLifecycleProject(id);
  try {
    assert.equal(reopened.workingSnapshot().read("logic:0")?.content, content);
  } finally {
    reopened.dispose();
  }
});

test("switching projects refreshes the derived LOGIC and the picture editor's native bytes", async () => {
  const open = async (label: string) =>
    openLifecycleProject(
      await storeLifecycleProject(label, {
        "logic:0": "return;",
        [logicKey]: assembleLogic(`print("${label}"); return;`, { dictionary: new Map() }).payload,
        [pictureKey]: blankPicture,
      }),
    );
  const first = await open("Garden");
  const next = await open("Library");
  const workspace = mountWorkspace(first);
  try {
    assert.match(workspace.project.text(logicKey)!, /Garden/);
    const oldPicture = workspace.project.native(pictureKey);
    assert.deepEqual(oldPicture, blankPicture);
    assert.equal(
      workspace.project.native(pictureKey),
      oldPicture,
      "stable while editing one project",
    );
    workspace.switchProject(next);
    await nextTick();
    assert.match(workspace.project.text(logicKey)!, /Library/);
    const newPicture = workspace.project.native(pictureKey);
    assert.deepEqual(newPicture, blankPicture);
    assert.notEqual(newPicture, oldPicture, "the new editor gets its own picture buffer");
  } finally {
    workspace.scope.stop();
    first.dispose();
    next.dispose();
  }
});

test("closing the workspace retires its Launch editor registration", async (t) => {
  Object.defineProperty(globalThis, "window", { value: new EventTarget(), configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const owner = await openLifecycleProject(
    await storeLifecycleProject("launch-registration", {
      "logic:0": "return;",
      [logicKey]: "return;",
    }),
  );
  const workspace = mountWorkspace(owner);
  try {
    workspace.mountLaunches();
    workspace.editor.requestLaunchEditor("edit");
    assert.equal(workspace.editor.selected.value, "launches:1");
    workspace.editor.close("launches:1");
    workspace.scope.stop();
    workspace.editor.requestLaunchEditor("edit");
    assert.equal(workspace.editor.selected.value, undefined);
    assert.match(workspace.editor.error.value, /launch editor is still opening/i);
  } finally {
    workspace.scope.stop();
    owner.dispose();
  }
});

for (const retire of ["close", "switch", "refresh", "refresh before read"] as const) {
  test(`an old trace refresh cannot publish after ${retire}`, async (t) => {
    const base = { "logic:0": "return;", [pictureKey]: blankPicture };
    const rgba = Uint8Array.of(255, 0, 0, 255);
    const attachments = traceImageChanges(
      base,
      pictureKey,
      {
        title: "Illustration",
        mime: "image/png",
        rgba,
        encoded: encodePngRgba(1, 1, rgba),
        width: 1,
        height: 1,
      },
      0.6,
      true,
    );
    const documents = { ...base };
    for (const { key, content } of attachments) {
      assert.notEqual(content, null);
      Object.assign(documents, { [key]: content });
    }
    const name = retire.replaceAll(" ", "-");
    const first = await openLifecycleProject(
      await storeLifecycleProject(`trace-${name}`, documents),
    );
    const next = await openLifecycleProject(await storeLifecycleProject(`no-trace-${name}`, base));
    const workspace = mountWorkspace(first);
    try {
      await waitUntil(
        () => workspace.project.traceUnderlays.value[pictureKey]?.opacity === 0.6,
        "an attached workspace renders the trace",
      );
      const originalTrace = workspace.project.traceUnderlays.value;
      const publications: (number | undefined)[] = [];
      const stop = watch(
        workspace.project.traceUnderlays,
        (value) => publications.push(value[pictureKey]?.opacity),
        { flush: "sync" },
      );
      t.after(stop);
      const snapshot = first.workingSnapshot.bind(first);
      const refreshed = Promise.withResolvers<void>();
      let reads = 0;
      t.mock.method(first, "workingSnapshot", () => {
        reads++;
        if (reads === 2 && retire !== "refresh before read") {
          if (retire === "close") workspace.scope.stop();
          else if (retire === "switch") workspace.switchProject(next);
          else workspace.project.refresh();
          refreshed.resolve();
        }
        return snapshot();
      });
      workspace.project.refresh();
      if (retire === "refresh before read") workspace.project.refresh();
      else await refreshed.promise;
      // The refresh loads presentation code after reading documents. Let both imports settle.
      await import("../src/studio/creative/tracePresentation.ts");
      await scheduler.yield();
      if (retire === "close") {
        assert.equal(workspace.project.traceUnderlays.value, originalTrace);
        assert.deepEqual(publications, []);
      } else if (retire === "switch") {
        assert.deepEqual(workspace.project.traceUnderlays.value, {});
        assert.deepEqual(publications, [undefined]);
      } else {
        assert.deepEqual(publications, [0.6], "only the new refresh publishes the underlay");
        if (retire === "refresh before read") {
          assert.equal(reads, 3, "two trace checks and only the latest project's document read");
        }
      }
    } finally {
      workspace.scope.stop();
      first.dispose();
      next.dispose();
    }
  });
}
