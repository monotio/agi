import assert from "node:assert/strict";
import { test } from "node:test";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { testProjectId } from "./identity.ts";
import {
  createContainer,
  containerFromResources,
  openContainer,
} from "../../src/container/container.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { compileProjectLogic } from "../../src/authoring/projectLogic.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { commitProject, loadAuthoredGameWithHistoryLifetime } from "../src/project/gameStorage.ts";
import { openEditableProject } from "../src/project/editableProject.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import type {
  PreviewUpdateCandidateMessage,
  PreviewUpdateOutcome,
  WorkerControl,
} from "../src/worker/workerProtocol.ts";
import { projectAdmissionIdentity } from "../src/worker/projectAdmission.ts";

const records = installIndexedDbFixture();
installWebLocksFixture();

const storageValues = new Map<string, string>();
const memoryStorage = {
  get length() {
    return storageValues.size;
  },
  key: (index: number) => [...storageValues.keys()][index] ?? null,
  getItem: (key: string) => storageValues.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storageValues.set(key, value);
  },
  removeItem: (key: string) => {
    storageValues.delete(key);
  },
} as Storage;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memoryStorage });

function makeCandidate(
  compiled: ReturnType<typeof compileProjectDocuments>,
  sourceBindings: PreviewUpdateCandidateMessage["sourceBindings"],
): PreviewUpdateCandidateMessage {
  const docs = compiled.documents();
  const sources = Object.fromEntries(
    Object.entries(docs)
      .filter(([key, value]) => key.startsWith("logic:") && typeof value === "string")
      .map(([key, value]) => [key.slice(6), value as string]),
  );
  return {
    files: Object.fromEntries(compiled.files()),
    profile: "2.936",
    sources,
    sourceBindings,
    buildId: compiled.build.identity.buildId,
    revision: compiled.build.identity.revision,
    origins: Object.keys(docs).map((key) => ({ key, version: 1 })),
    documents: writeProjectWorkspace(docs),
    documentId: projectDocumentId(docs, sha256Hex),
  };
}

test("editableProject, debugController, projectAdmission, and compileProjectDocuments agree on buildId with named flags and variables", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = {
    error_number: { kind: "variable" as const, num: 5 },
    game_won: { kind: "flag" as const, num: 50 },
  };
  const initialSource = "if (error_number > 0) {\n  set(game_won);\n}\nreturn;";
  const editedSource = "if (error_number > 1) {\n  set(game_won);\n}\nreturn;";
  const baseDocuments = {
    bindings: JSON.stringify(bindings),
    "logic:0": initialSource,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };

  const compiledInitial = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: baseDocuments,
  });
  const expectedInitialBuildId = compiledInitial.build.identity.buildId;
  assert.equal(compiledInitial.build.logics[0]!.authored, initialSource);

  const compiledEdited = compileProjectDocuments({
    files: Object.fromEntries(compiledInitial.files()),
    profileId: "2.936",
    documents: { ...baseDocuments, "logic:0": editedSource },
  });
  const expectedEditedBuildId = compiledEdited.build.identity.buildId;
  assert.notEqual(expectedEditedBuildId, expectedInitialBuildId);

  // 1. editableProject.ts: baseBuildId on open and buildSelected after edit.
  const projectId = testProjectId("binding-kinds-callers");
  await commitProject({
    projectId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: expectedInitialBuildId,
    documents: [],
    data: {
      title: "Typed Bindings",
      files: Object.fromEntries(compiledInitial.files()),
      words: [],
      workspace: writeProjectWorkspace(baseDocuments),
      authoringConventions: { version: 1 },
    },
  });

  const editable = await openEditableProject(projectId);
  assert.equal(editable.inspection.diagnostics.length, 0);
  assert.equal(editable.savedIdentity().buildId, expectedInitialBuildId);

  editable.draft.edit("logic:0", editedSource, editable.draft.capture().version("logic:0"));
  const editableCandidate = editable.buildSelected(["logic:0"]);
  assert.equal(editableCandidate.buildId, expectedEditedBuildId);
  const committed = await editable.commitCandidate(editableCandidate);
  assert.equal(committed.saved.buildId, expectedEditedBuildId);
  const reopenedEditable = await openEditableProject(projectId);
  assert.equal(reopenedEditable.savedIdentity().buildId, expectedEditedBuildId);

  // 2. projectAdmission.ts + debugController.ts on a real worker Engine.
  const control: WorkerControl[] = [];
  const ctx = createWorkerContext({
    control: (msg) => control.push(msg),
    presentation: () => {},
    now: () => 0,
  });
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());

  const initialCandidate = makeCandidate(compiledInitial, bindings);
  assert.ok(initialCandidate.documents);
  onWorkerMessage(ctx, {
    type: "boot",
    files: initialCandidate.files,
    words: [],
    profile: "2.936",
    projectMode: "create",
    projectDocuments: initialCandidate.documents,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  // Tick once so the game enters room 1 and draws picture:1 before live-patching it.
  ctx.run.engine!.tick();
  ctx.run.engine!.tick();

  const admission = projectAdmissionIdentity(ctx, ctx.run.projectAdmission);
  assert.ok(admission);
  assert.equal(admission.buildId, expectedInitialBuildId);

  // Attach debugger directly with named flag and variable bindings.
  onWorkerMessage(ctx, {
    type: "debugAttach",
    id: 1,
    sources: { "0": initialSource },
    sourceBindings: bindings,
    bindings,
  });
  await ctx.debuggerLoader.loading;
  const attached = control.findLast((msg) => msg.type === "debugAttached");
  assert.ok(attached?.type === "debugAttached", JSON.stringify(control.at(-1)));
  assert.equal(attached.buildId, expectedInitialBuildId);

  // Admit the edited typed-binding LOGIC through projectAdmission.ts and confirm
  // both admission and the re-bound debug session agree on the edited buildId.
  const editedCandidate = makeCandidate(compiledEdited, bindings);
  onWorkerMessage(ctx, {
    type: "previewUpdate",
    id: 2,
    runToken: ctx.run.projectAdmission!.runToken,
    expected: admission,
    candidate: editedCandidate,
  });
  const updateResult = control.findLast((msg) => msg.type === "previewUpdateResult");
  assert.ok(
    updateResult?.type === "previewUpdateResult" && updateResult.status === "committed",
    JSON.stringify(updateResult),
  );
  assert.equal(updateResult.current?.buildId, expectedEditedBuildId);
  assert.equal(ctx.run.debugger.buildId, expectedEditedBuildId);
});

test("an unrelated PICTURE edit preserves untouched v1.2.x LOGIC bytes across worker admission, save, reopen, and Undo, while editing LOGIC or bindings runs fresh typed validation", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = {
    score_var: { kind: "variable" as const, num: 50 },
    door_open: { kind: "flag" as const, num: 51 },
  };
  const untypedBindings = {
    score_var: { num: 50 },
    door_open: { num: 51 },
  };
  const logic0Source = "v10 = score_var;\nif (v0 == 0) { new.room(1); }\ncall.v(v0);\nreturn;";
  const logic1Source =
    "door_open = 1;\nif (isset(f5)) { load.pic(v0); draw.pic(v0); discard.pic(v0); show.pic(); }\nreturn;";
  const initialPicture = Uint8Array.of(255);
  const editedPicture = Uint8Array.of(240, 3, 255);

  const legacyLogic0Bytes = compileProjectLogic(logic0Source, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: untypedBindings,
  }).assembly.payload;
  const legacyLogic1Bytes = compileProjectLogic(logic1Source, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: untypedBindings,
  }).assembly.payload;
  const typedLogic0Bytes = compileProjectLogic(logic0Source, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings,
  }).assembly.payload;
  assert.notDeepEqual([...legacyLogic0Bytes], [...typedLogic0Bytes]);

  const container = containerFromResources({
    logic: new Map([
      [0, legacyLogic0Bytes],
      [1, legacyLogic1Bytes],
    ]),
    picture: new Map([[1, initialPicture]]),
  });
  container.putFile("WORDS.TOK", buildWordsTok([]));
  const legacyFiles = Object.fromEntries(container.files);
  const baseDocuments = {
    bindings: JSON.stringify(bindings),
    "logic:0": logic0Source,
    "logic:1": logic1Source,
    "picture:1": initialPicture,
    words: buildWordsTok([]),
  };

  const projectId = testProjectId("legacy-untouched-logic");
  await commitProject({
    projectId,
    workspaceId: "legacy-seed",
    commitId: "legacy-seed",
    expected: null,
    buildId: "0".repeat(64),
    documents: [],
    data: {
      title: "Legacy v1.2.6 Project",
      files: legacyFiles,
      words: [],
      workspace: writeProjectWorkspace(baseDocuments),
      authoringConventions: { version: 1 },
    },
  });

  // Boot a real worker against the v1.2.6 project to verify worker admission too.
  const control: WorkerControl[] = [];
  const ctx = createWorkerContext({
    control: (msg) => control.push(msg),
    presentation: () => {},
    now: () => 0,
  });
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());

  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  assert.ok(opened.data.workspace);
  onWorkerMessage(ctx, {
    type: "boot",
    files: opened.data.files,
    words: [],
    profile: "2.936",
    projectMode: "create",
    projectDocuments: opened.data.workspace,
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  // Tick once so the game enters room 1 and draws picture:1 before live-patching it.
  ctx.run.engine!.tick();
  ctx.run.engine!.tick();

  let txId = 1;
  const workerAdmit = async (
    compiled: ReturnType<typeof compileProjectDocuments>,
    versions: { key: string; version: number }[],
  ): Promise<PreviewUpdateOutcome> => {
    const expected = projectAdmissionIdentity(ctx, ctx.run.projectAdmission)!;
    const docs = compiled.documents();
    const candidate: PreviewUpdateCandidateMessage = {
      files: Object.fromEntries(compiled.files()),
      profile: "2.936",
      sources: Object.fromEntries(
        Object.entries(docs)
          .filter(([key, value]) => key.startsWith("logic:") && typeof value === "string")
          .map(([key, value]) => [key.slice(6), value as string]),
      ),
      sourceBindings: JSON.parse((docs["bindings"] as string | undefined) ?? "{}"),
      buildId: compiled.build.identity.buildId,
      revision: compiled.build.identity.revision,
      origins: versions,
      documents: writeProjectWorkspace(docs),
      documentId: projectDocumentId(docs, sha256Hex),
    };
    const id = ++txId;
    onWorkerMessage(ctx, {
      type: "previewUpdate",
      id,
      runToken: ctx.run.projectAdmission!.runToken,
      expected,
      candidate,
    });
    const result = control.findLast((msg) => msg.type === "previewUpdateResult" && msg.id === id);
    assert.ok(result?.type === "previewUpdateResult");
    const { type: _type, id: _id, runToken: _token, ...outcome } = result;
    return outcome;
  };

  const owner = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: ctx.run.projectAdmission!.runToken,
      admit: workerAdmit,
    },
  });
  t.after(() => owner.dispose());
  await owner.ready;
  assert.deepEqual(owner.capture().diagnostics, []);

  // Unrelated PICTURE edit must preserve both untouched LOGIC payloads byte-for-byte.
  const picResult = await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Draw picture", [
      { key: "picture:1", content: editedPicture },
    ]),
    label: "Draw picture",
    origin: "picture",
    author: "creator",
  });
  assert.equal(
    picResult.status,
    "committed",
    JSON.stringify({ picResult, lastControl: control.at(-1) }),
  );
  await owner.flush();

  const liveContainer = openContainer(ctx.run.engine!.containerFiles);
  assert.deepEqual([...liveContainer.getResource("logic", 0)!], [...legacyLogic0Bytes]);
  assert.deepEqual([...liveContainer.getResource("logic", 1)!], [...legacyLogic1Bytes]);
  assert.deepEqual([...liveContainer.getResource("picture", 1)!], [...editedPicture]);
  owner.dispose();

  // Reopen and verify saved LOGIC bytes and authored text survived intact.
  const reloaded = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const savedContainer = openContainer(new Map(Object.entries(reloaded.data.files)));
  assert.deepEqual([...savedContainer.getResource("logic", 0)!], [...legacyLogic0Bytes]);
  assert.deepEqual([...savedContainer.getResource("logic", 1)!], [...legacyLogic1Bytes]);

  const reopened = openProjectSession({
    data: reloaded.data,
    lifetime: reloaded.lifetime!,
    admission: {
      runToken: "reopened-run",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.capture().diagnostics, []);
  assert.equal(reopened.model.capture().read("logic:0")!.content, logic0Source);
  assert.equal(reopened.model.capture().read("logic:1")!.content, logic1Source);

  // Undo the PICTURE edit and verify untouched LOGIC payloads stay byte-identical.
  const undoResult = await reopened.undo();
  assert.equal(undoResult?.status, "committed", JSON.stringify(undoResult));
  await reopened.flush();
  const afterUndo = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const afterUndoContainer = openContainer(new Map(Object.entries(afterUndo.data.files)));
  assert.deepEqual([...afterUndoContainer.getResource("picture", 1)!], [...initialPicture]);
  assert.deepEqual([...afterUndoContainer.getResource("logic", 0)!], [...legacyLogic0Bytes]);
  assert.deepEqual([...afterUndoContainer.getResource("logic", 1)!], [...legacyLogic1Bytes]);

  // Editing LOGIC 1 (even comment-only) must run fresh typed validation and reject flag assignment.
  const invalidLogicEdit = await reopened.submit({
    proposal: reopened.model.propose(reopened.model.capture(), "Touch logic 1", [
      { key: "logic:1", content: `// edited\n${logic1Source}` },
    ]),
    label: "Touch logic 1",
    origin: "logic",
    author: "creator",
  });
  assert.equal(invalidLogicEdit.status, "diagnostics");
  assert.ok(
    invalidLogicEdit.diagnostics.some(
      (d) => d.document === "logic:1" && d.severity === "error" && /door_open/.test(d.message),
    ),
    JSON.stringify(invalidLogicEdit.diagnostics),
  );
  // Undo the broken typing so logic:1 returns to its saved state.
  await reopened.undo();

  // Editing LOGIC 0 (even comment-only) must recompile it with typed variable semantics (assignv).
  const typedLogicEdit = await reopened.submit({
    proposal: reopened.model.propose(reopened.model.capture(), "Touch logic 0", [
      { key: "logic:0", content: `// edited\n${logic0Source}` },
    ]),
    label: "Touch logic 0",
    origin: "logic",
    author: "creator",
  });
  assert.equal(typedLogicEdit.status, "committed", JSON.stringify(typedLogicEdit));
  const afterLogic0Edit = openContainer(reopened.model.capture().lastAdmissibleBuild!.files());
  assert.deepEqual([...afterLogic0Edit.getResource("logic", 0)!], [...typedLogic0Bytes]);
  // Untouched LOGIC 1 still stayed byte-identical while LOGIC 0 got fresh typed compilation.
  assert.deepEqual([...afterLogic0Edit.getResource("logic", 1)!], [...legacyLogic1Bytes]);

  // Editing bindings must trigger fresh typed validation on untouched LOGIC 1 too.
  const bindingsEdit = await reopened.submit({
    proposal: reopened.model.propose(reopened.model.capture(), "Add binding", [
      {
        key: "bindings",
        content: JSON.stringify({ ...bindings, extra_flag: { kind: "flag", num: 60 } }),
      },
    ]),
    label: "Add binding",
    origin: "logic",
    author: "creator",
  });
  assert.equal(bindingsEdit.status, "diagnostics");
  assert.ok(
    bindingsEdit.diagnostics.some(
      (d) => d.document === "logic:1" && d.severity === "error" && /door_open/.test(d.message),
    ),
    JSON.stringify(bindingsEdit.diagnostics),
  );
});
