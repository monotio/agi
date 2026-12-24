import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
import { compileProjectSelection } from "../../src/authoring/projectSelection.ts";
import { ProjectDraft } from "../../src/authoring/projectDraft.ts";
import { ProjectHistory } from "../../src/authoring/projectHistory.ts";
import { writeProjectHistory } from "../../src/authoring/projectHistoryCodec.ts";
import { ProjectModel } from "../../src/authoring/projectModel.ts";
import { captureAgentWorkspace } from "../../src/authoring/projectAgentCandidate.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { commitProject, loadAuthoredGameWithHistoryLifetime } from "../src/project/gameStorage.ts";
import { openEditableProject } from "../src/project/editableProject.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { inspectPartDraftRemovals } from "../src/project/projectPartDrafts.ts";
import { compileWorkingProjectImage } from "../src/project/projectWorkingImage.ts";
import { decodeJournalValue } from "../src/project/projectJournalCapture.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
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

test("selective buildSelected on picture:1 preserves unselected v1.2.x LOGIC bytes across commit and reopen", async () => {
  records.clear();
  storageValues.clear();

  const sample = JSON.parse(
    readFileSync(new URL("./formats/compact-journal-v1.2.6.json", import.meta.url), "utf8"),
  ) as { projectId: CachedGameData["projectId"]; lifetime: string; base: unknown };
  const baseData = decodeJournalValue(sample.base) as CachedGameData;
  const originalLogic1 = openContainer(new Map(Object.entries(baseData.files))).getResource(
    "logic",
    1,
  )!;
  assert.equal(originalLogic1[2], 0x03, "v1.2.6 fixture LOGIC 1 uses assignn (opcode 0x03)");

  records.set(sample.projectId, {
    ...structuredClone(baseData),
    format: "monotio.agi.stored-project",
    version: 1,
  });
  records.set(`lifetime/${sample.projectId}`, {
    projectId: `lifetime/${sample.projectId}`,
    epoch: sample.lifetime,
    deleted: false,
  });

  const editable = await openEditableProject(sample.projectId);
  const editedPic = Uint8Array.of(240, 3, 255);
  editable.draft.edit("picture:1", editedPic, editable.draft.capture().version("picture:1"));
  const picCandidate = editable.buildSelected(["picture:1"]);
  assert.deepEqual(
    [...openContainer(new Map(Object.entries(picCandidate.files()))).getResource("logic", 1)!],
    [...originalLogic1],
    "selective picture build must not recompile unselected LOGIC 1",
  );
  await editable.commitCandidate(picCandidate);

  const reopened = await openEditableProject(sample.projectId);
  const savedLogic1 = openContainer(
    new Map(Object.entries(reopened.storedData().files)),
  ).getResource("logic", 1)!;
  assert.deepEqual([...savedLogic1], [...originalLogic1]);

  // Editing LOGIC 1 directly must still compile freshly with typed variable semantics (assignv).
  reopened.draft.edit(
    "logic:1",
    "v10 = score_var; // touched\nreturn;",
    reopened.draft.capture().version("logic:1"),
  );
  const logicCandidate = reopened.buildSelected(["logic:1"]);
  const rebuiltLogic1 = openContainer(new Map(Object.entries(logicCandidate.files()))).getResource(
    "logic",
    1,
  )!;
  assert.equal(rebuiltLogic1[2], 0x04, "edited LOGIC 1 must compile to assignv (opcode 0x04)");
});

test("reopening a session after a rejected flag assignment keeps the diagnostic and refuses to promote the draft", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = {
    game_won: { kind: "flag" as const, num: 50 },
  };
  const initialLogic0 = "v50 = 1;\nreturn;";
  const rejectedLogic0 = "game_won = 1;\nreturn;";
  const baseDocuments = {
    bindings: JSON.stringify(bindings),
    "logic:0": initialLogic0,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: baseDocuments,
  });
  const projectId = testProjectId("reopen-rejected-flag");
  await commitProject({
    projectId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: compiled.build.identity.buildId,
    documents: [],
    data: {
      title: "Rejected Flag Draft",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(baseDocuments),
      authoringConventions: { version: 1 },
    },
  });

  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const session = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "reject-first",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.ready;

  const rejected = await session.submit({
    proposal: session.model.propose(session.model.capture(), "Assign flag", [
      { key: "logic:0", content: rejectedLogic0 },
    ]),
    label: "Assign flag",
    origin: "logic",
    author: "creator",
  });
  assert.equal(rejected.status, "diagnostics");
  assert.ok(
    rejected.diagnostics.some(
      (d) => d.document === "logic:0" && d.severity === "error" && /game_won/.test(d.message),
    ),
  );
  await session.flush();
  session.dispose();

  const reloaded = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const reopened = openProjectSession({
    data: reloaded.data,
    lifetime: reloaded.lifetime!,
    admission: {
      runToken: "reopen-after-reject",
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

  assert.ok(
    reopened
      .capture()
      .diagnostics.some(
        (d) => d.document === "logic:0" && d.severity === "error" && /game_won/.test(d.message),
      ),
    `expected rejected flag diagnostic on reopen, got ${JSON.stringify(reopened.capture().diagnostics)}`,
  );
  assert.equal(
    reopened.model.capture().lastAdmissibleBuild!.documents()["logic:0"],
    initialLogic0,
    "reopen must keep the last accepted source image, not promote the rejected draft",
  );
  const blockedPic = await reopened.submit({
    proposal: reopened.model.propose(reopened.model.capture(), "Edit pic while broken", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
    label: "Edit pic while broken",
    origin: "picture",
    author: "creator",
  });
  assert.equal(blockedPic.status, "diagnostics");
  reopened.dispose();

  // Also verify a v1.2.6 legacy base (`v10 = score_var;`) followed by a rejected flag
  // assignment (`v10 = door_open;`, same slot 50) keeps the diagnostic across reopen.
  const legacyBindings = {
    door_open: { kind: "flag" as const, num: 50 },
    score_var: { kind: "variable" as const, num: 50 },
  };
  const legacyLogic0 = "v10 = score_var;\nreturn;";
  const rejectedLegacyEdit = "v10 = door_open;\nreturn;";
  const legacyPayload = compileProjectLogic(legacyLogic0, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: { door_open: { num: 50 }, score_var: { num: 50 } },
  }).assembly.payload;
  const legacyContainer = containerFromResources({
    logic: new Map([[0, legacyPayload]]),
    picture: new Map([[1, Uint8Array.of(255)]]),
  });
  legacyContainer.putFile("WORDS.TOK", buildWordsTok([]));
  const legacyDocs = {
    bindings: JSON.stringify(legacyBindings),
    "logic:0": legacyLogic0,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };
  const legacyId = testProjectId("reopen-rejected-on-legacy");
  await commitProject({
    projectId: legacyId,
    workspaceId: "legacy-seed",
    commitId: "legacy-seed",
    expected: null,
    buildId: "0".repeat(64),
    documents: [],
    data: {
      title: "Legacy Base Rejected Draft",
      files: Object.fromEntries(legacyContainer.files),
      words: [],
      workspace: writeProjectWorkspace(legacyDocs),
      authoringConventions: { version: 1 },
    },
  });
  const openedLegacy = (await loadAuthoredGameWithHistoryLifetime(legacyId))!;
  const legacySession = openProjectSession({
    data: openedLegacy.data,
    lifetime: openedLegacy.lifetime!,
    admission: {
      runToken: "legacy-reject",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => legacySession.dispose());
  await legacySession.ready;
  const legacyRejected = await legacySession.submit({
    proposal: legacySession.model.propose(legacySession.model.capture(), "Assign flag to var", [
      { key: "logic:0", content: rejectedLegacyEdit },
    ]),
    label: "Assign flag to var",
    origin: "logic",
    author: "creator",
  });
  assert.equal(legacyRejected.status, "diagnostics");
  await legacySession.flush();
  legacySession.dispose();

  const reloadedLegacy = (await loadAuthoredGameWithHistoryLifetime(legacyId))!;
  const reopenedLegacy = openProjectSession({
    data: reloadedLegacy.data,
    lifetime: reloadedLegacy.lifetime!,
    admission: {
      runToken: "legacy-reopen",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => reopenedLegacy.dispose());
  await reopenedLegacy.ready;
  assert.ok(
    reopenedLegacy
      .capture()
      .diagnostics.some(
        (d) =>
          d.document === "logic:0" &&
          d.severity === "error" &&
          /A variable holds a number/.test(d.message),
      ),
    JSON.stringify(reopenedLegacy.capture().diagnostics),
  );
  assert.equal(
    reopenedLegacy.model.capture().lastAdmissibleBuild!.documents()["logic:0"],
    legacyLogic0,
  );
});

test("captureAgentWorkspace and inspectPartDraftRemovals preserve untouched v1.2.x LOGIC bytes and avoid spurious LOGIC errors", () => {
  const sample = JSON.parse(
    readFileSync(new URL("./formats/compact-journal-v1.2.6.json", import.meta.url), "utf8"),
  ) as { base: unknown };
  const baseData = decodeJournalValue(sample.base) as CachedGameData;
  const baseDocs = readProjectWorkspace(baseData.workspace!);
  const originalLogic1 = openContainer(new Map(Object.entries(baseData.files))).getResource(
    "logic",
    1,
  )!;
  assert.equal(originalLogic1[2], 0x03);

  // 1. Agent workspace on v1.2.6 fixture must stage the exact saved opcode (0x03), not 0x04.
  const ws = captureAgentWorkspace({
    draft: new ProjectDraft(baseDocs),
    files: baseData.files,
    profileId: "2.936",
  });
  assert.equal(ws.compilable, true, JSON.stringify(ws.diagnostics));
  const stagedLogic1 = ws.openToolState().state.container.getResource("logic", 1)!;
  assert.deepEqual([...stagedLogic1], [...originalLogic1]);

  // 2. Agent proposal and Studio removal preview on untouched legacy flag assignment.
  const bindings = { door_open: { kind: "flag" as const, num: 51 } };
  const legacyLogic1 = "door_open = 1;\nreturn;";
  const legacyPayload = compileProjectLogic(legacyLogic1, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: { door_open: { num: 51 } },
  }).assembly.payload;
  const legacyContainer = containerFromResources({
    logic: new Map([
      [
        0,
        compileProjectLogic("return;", {
          profile: DEFAULT_V2_PROFILE,
          dictionary: new Map(),
          bindings,
        }).assembly.payload,
      ],
      [1, legacyPayload],
    ]),
    picture: new Map([[1, Uint8Array.of(255)]]),
  });
  legacyContainer.putFile("WORDS.TOK", buildWordsTok([]));
  const legacyFiles = Object.fromEntries(legacyContainer.files);
  const legacyDocs = {
    bindings: JSON.stringify(bindings),
    "logic:0": "return;",
    "logic:1": legacyLogic1,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };

  const legacyAgent = captureAgentWorkspace({
    draft: new ProjectDraft(legacyDocs),
    files: legacyFiles,
    profileId: "2.936",
  });
  assert.equal(legacyAgent.compilable, true, JSON.stringify(legacyAgent.diagnostics));
  assert.doesNotThrow(() =>
    legacyAgent.propose("Edit picture only", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
  );
  assert.throws(
    () =>
      legacyAgent.propose("Edit legacy logic", [
        { key: "logic:1", content: "door_open = 1; // touched\nreturn;" },
      ]),
    /does not build/,
  );

  // Studio removal preview of unreferenced picture:1 must not report a LOGIC 1 compile error.
  const legacyBuild = compileProjectDocuments({
    files: legacyFiles,
    profileId: "2.936",
    documents: legacyDocs,
    base: { documents: legacyDocs, profileId: "2.936" },
  });
  const model = new ProjectModel({
    documents: legacyDocs,
    digest: sha256Hex,
    build: legacyBuild,
  });
  const removalProblems = inspectPartDraftRemovals(
    model.capture(),
    ["picture:1"],
    DEFAULT_V2_PROFILE,
  );
  assert.deepEqual(removalProblems, []);
});

test("reopening retains a comment-only v1.2.6 edit so a later picture-only save preserves LOGIC bytes", async (t) => {
  records.clear();
  storageValues.clear();

  const sample = JSON.parse(
    readFileSync(new URL("./formats/compact-journal-v1.2.6.json", import.meta.url), "utf8"),
  ) as { projectId: CachedGameData["projectId"]; lifetime: string; base: unknown };
  const baseData = decodeJournalValue(sample.base) as CachedGameData;
  const baseDocs = readProjectWorkspace(baseData.workspace!);
  const originalLogic1 = openContainer(new Map(Object.entries(baseData.files))).getResource(
    "logic",
    1,
  )!;
  assert.equal(originalLogic1[2], 0x03, "v1.2.6 fixture LOGIC 1 uses assignn (opcode 0x03)");

  // Simulate a comment-only LOGIC 1 edit accepted by tagged v1.2.6: History holds
  // both the original source and the commented source, while files keep opcode 0x03.
  const commentedLogic1 = `// comment saved in v1.2.6\n${baseDocs["logic:1"] as string}`;
  const commentedDocs = { ...baseDocs, "logic:1": commentedLogic1 };
  const history = new ProjectHistory(sha256Hex);
  history.record(baseDocs, {
    label: "Opened",
    origin: "template",
    author: "creator",
    time: 1,
  });
  history.record(commentedDocs, {
    label: "Add comment",
    origin: "logic",
    author: "creator",
    time: 100,
  });
  const updatedData: CachedGameData = {
    ...structuredClone(baseData),
    workspace: writeProjectWorkspace(commentedDocs),
    projectHistory: writeProjectHistory(history.capture(), sha256Hex),
  };

  records.set(sample.projectId, {
    ...updatedData,
    format: "monotio.agi.stored-project",
    version: 1,
  });
  records.set(`lifetime/${sample.projectId}`, {
    projectId: `lifetime/${sample.projectId}`,
    epoch: sample.lifetime,
    deleted: false,
  });

  const opened = (await loadAuthoredGameWithHistoryLifetime(sample.projectId))!;
  const session = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "comment-reopen",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.ready;

  assert.equal(
    session.model.capture().lastAdmissibleBuild!.documents()["logic:1"],
    commentedLogic1,
    "reopen must retain the latest comment-only v1.2.6 source as lastAdmissibleBuild",
  );

  // Saving only picture:1 must keep LOGIC 1 at opcode 0x03 (assignn), not opcode 0x04.
  const picResult = await session.submit({
    proposal: session.model.propose(session.model.capture(), "Draw picture", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
    label: "Draw picture",
    origin: "picture",
    author: "creator",
  });
  assert.equal(picResult.status, "committed", JSON.stringify(picResult));
  const afterLogic1 = openContainer(
    session.model.capture().lastAdmissibleBuild!.files(),
  ).getResource("logic", 1)!;
  assert.deepEqual([...afterLogic1], [...originalLogic1]);
});

test("selective buildSelected on picture:1 never promotes a previously rejected flag-assignment draft", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = { game_won: { kind: "flag" as const, num: 50 } };
  const initialLogic0 = "v50 = 1;\nreturn;";
  const rejectedLogic0 = "game_won = 1;\nreturn;";
  const baseDocuments = {
    bindings: JSON.stringify(bindings),
    "logic:0": initialLogic0,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: baseDocuments,
  });
  const projectId = testProjectId("selective-no-promote-rejected");
  await commitProject({
    projectId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: compiled.build.identity.buildId,
    documents: [],
    data: {
      title: "Selective No Promote",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(baseDocuments),
      authoringConventions: { version: 1 },
    },
  });

  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const session = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "reject-before-selective",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.ready;

  const rejected = await session.submit({
    proposal: session.model.propose(session.model.capture(), "Assign flag", [
      { key: "logic:0", content: rejectedLogic0 },
    ]),
    label: "Assign flag",
    origin: "logic",
    author: "creator",
  });
  assert.equal(rejected.status, "diagnostics");
  await session.flush();
  session.dispose();

  // Reopen through openEditableProject and commit only picture:1.
  const editable = await openEditableProject(projectId);
  const editedPic = Uint8Array.of(240, 3, 255);
  editable.draft.edit("picture:1", editedPic, editable.draft.capture().version("picture:1"));
  const candidate = editable.buildSelected(["picture:1"]);
  assert.equal(
    candidate.documents()["logic:0"],
    initialLogic0,
    "selective save must build over the verified runnable baseline, never the rejected draft",
  );
  await editable.commitCandidate(candidate);

  const reloaded = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const nextSession = openProjectSession({
    data: reloaded.data,
    lifetime: reloaded.lifetime!,
    admission: {
      runToken: "after-selective",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => nextSession.dispose());
  await nextSession.ready;

  assert.equal(
    nextSession.model.capture().lastAdmissibleBuild!.documents()["logic:0"],
    initialLogic0,
    "reopened session must never list the rejected flag assignment as runnable",
  );
  assert.notEqual(nextSession.model.capture().documents()["logic:0"], rejectedLogic0);

  // Direct compileProjectSelection with explicit verified baseDocuments also refuses
  // to preserve a rejected flag-assignment draft sitting in the draft's saved slot.
  const taintedDraft = new ProjectDraft({ ...baseDocuments, "logic:0": rejectedLogic0 });
  taintedDraft.edit("picture:1", editedPic, taintedDraft.capture().version("picture:1"));
  assert.throws(
    () =>
      compileProjectSelection({
        draft: taintedDraft,
        files: Object.fromEntries(compiled.files()),
        profileId: "2.936",
        keys: ["picture:1"],
        baseDocuments,
      }),
    /game_won is a flag\./,
  );
});

test("workspaceAgent approval reports the committed opcode-4 revision when changing v10 = 51 to v10 = score_var", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = { score_var: { kind: "variable" as const, num: 51 } };
  const initialLogic0 = "v10 = 51;\nreturn;";
  const editedLogic0 = "v10 = score_var;\nreturn;";
  const baseDocuments = {
    bindings: JSON.stringify(bindings),
    "logic:0": initialLogic0,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: baseDocuments,
  });
  const projectId = testProjectId("agent-approval-opcode4-revision");
  await commitProject({
    projectId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: compiled.build.identity.buildId,
    documents: [],
    data: {
      title: "Agent Revision Check",
      files: Object.fromEntries(compiled.files()),
      words: [],
      workspace: writeProjectWorkspace(baseDocuments),
      authoringConventions: { version: 1 },
    },
  });

  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const session = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "agent-opcode4",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.ready;

  const beforeRevision = session.model.capture().lastAdmissibleBuild!.identity.revision;
  const advances: { before: string; after: string; nativeAdmission: boolean }[] = [];
  let expectedAdmission: string = beforeRevision;

  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "edit-logic",
              name: "propose_changes",
              input: {
                label: "Use score_var",
                changes: [{ key: "logic:0", content: editedLogic0 }],
              },
            },
          ],
        };
      },
      appendToolResults(entries) {
        assert.ok(
          entries.every(({ result }) => result.success),
          JSON.stringify(entries),
        );
      },
      async complete() {
        return { text: "Updated LOGIC 0 to assign score_var.", toolCalls: [] };
      },
    }),
  });
  agent.autoApprove = false;

  await agent.send("Use score_var instead of 51");
  assert.ok(agent.pending(), "agent must present a pending review");

  await agent.approve(undefined, {
    taskRuntime: {
      advanceRevision(before, after, nativeAdmission) {
        const committed = session.model.capture().lastAdmissibleBuild?.identity.revision;
        if (expectedAdmission !== before || committed !== after)
          throw new Error("The running game changed. Send the request again.");
        expectedAdmission = after;
        advances.push({ before, after, nativeAdmission });
      },
    },
  });

  const afterBuild = session.model.capture().lastAdmissibleBuild!;
  const afterLogic0 = openContainer(afterBuild.files()).getResource("logic", 0)!;
  assert.equal(afterLogic0[2], 0x04, "committed LOGIC 0 must use assignv (opcode 0x04)");
  assert.notEqual(afterBuild.identity.revision, beforeRevision);
  assert.deepEqual(advances, [
    {
      before: beforeRevision,
      after: afterBuild.identity.revision,
      nativeAdmission: true,
    },
  ]);
  assert.equal(
    computeResourceRevision(Object.fromEntries(afterBuild.files())),
    afterBuild.identity.revision,
  );
});

test("reopening createWorkspaceAgent preserves a saved picture-only pending review on untouched legacy flag assignment", async (t) => {
  records.clear();
  storageValues.clear();

  const bindings = { game_won: { kind: "flag" as const, num: 50 } };
  const legacyLogic0 = "game_won = 1;\nreturn;";
  const legacyPayload = compileProjectLogic(legacyLogic0, {
    profile: DEFAULT_V2_PROFILE,
    dictionary: new Map(),
    bindings: { game_won: { num: 50 } },
  }).assembly.payload;
  const legacyContainer = containerFromResources({
    logic: new Map([[0, legacyPayload]]),
    picture: new Map([[1, Uint8Array.of(255)]]),
  });
  legacyContainer.putFile("WORDS.TOK", buildWordsTok([]));
  const legacyFiles = Object.fromEntries(legacyContainer.files);
  const legacyDocs = {
    bindings: JSON.stringify(bindings),
    "logic:0": legacyLogic0,
    "picture:1": Uint8Array.of(255),
    words: buildWordsTok([]),
  };

  const projectId = testProjectId("agent-reopen-legacy-review");
  await commitProject({
    projectId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: "0".repeat(64),
    documents: [],
    data: {
      title: "Legacy Agent Review",
      files: legacyFiles,
      words: [],
      workspace: writeProjectWorkspace(legacyDocs),
      authoringConventions: { version: 1 },
    },
  });

  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const session = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "agent-legacy-create",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => session.dispose());
  await session.ready;

  const editedPic = "# simple line\nvis 4\nline 0,0 10,10\nend";
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "edit-pic",
              name: "propose_changes",
              input: {
                label: "Draw picture 1",
                changes: [{ key: "picture:1", content: editedPic }],
              },
            },
          ],
        };
      },
      appendToolResults(entries) {
        assert.ok(
          entries.every(({ result }) => result.success),
          JSON.stringify(entries),
        );
      },
      async complete() {
        return { text: "Proposed a picture update.", toolCalls: [] };
      },
    }),
  });
  agent.autoApprove = false;

  await agent.send("Draw picture 1");
  assert.ok(agent.pending(), "agent must save a pending review");
  await session.flush();
  session.dispose();

  const reloaded = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  const reopenedSession = openProjectSession({
    data: reloaded.data,
    lifetime: reloaded.lifetime!,
    admission: {
      runToken: "agent-legacy-reopen",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => reopenedSession.dispose());
  await reopenedSession.ready;

  const reopenedAgent = createWorkspaceAgent({
    session: reopenedSession,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  const pending = reopenedAgent.pending();
  assert.ok(pending, "saved pending review must survive reopening");
  assert.equal(pending.stale(), false, "saved pending review must not be stale on untouched base");

  await reopenedAgent.approve();
  const committedBuild = reopenedSession.model.capture().lastAdmissibleBuild!;
  assert.deepEqual(
    [...openContainer(committedBuild.files()).getResource("logic", 0)!],
    [...legacyPayload],
    "approving reopened picture review must preserve untouched legacy LOGIC 0 bytes",
  );
  assert.equal(reopenedSession.model.capture().read("picture:1")!.content, editedPic);
});

test("reopening a released v1.2.6 project with 100 notes-only commits runs O(1) full compilations", () => {
  const sample = JSON.parse(
    readFileSync(new URL("./formats/compact-journal-v1.2.6.json", import.meta.url), "utf8"),
  ) as { base: unknown };
  const baseData = decodeJournalValue(sample.base) as CachedGameData;
  const baseDocs = readProjectWorkspace(baseData.workspace!);
  const originalLogic1 = openContainer(new Map(Object.entries(baseData.files))).getResource(
    "logic",
    1,
  )!;
  assert.equal(originalLogic1[2], 0x03);

  const history = new ProjectHistory(sha256Hex);
  history.record(baseDocs, {
    label: "Opened",
    origin: "template",
    author: "creator",
    time: 0,
  });
  let latestDocs: Record<string, string | Uint8Array> = { ...baseDocs };
  for (let i = 1; i <= 100; i++) {
    latestDocs = { ...baseDocs, notes: `Note revision ${i}` };
    history.record(latestDocs, {
      label: `Notes ${i}`,
      origin: "guided",
      author: "creator",
      time: i,
    });
  }

  let fileEnumerations = 0;
  const countedFiles = new Proxy(baseData.files, {
    ownKeys(target) {
      fileEnumerations++;
      return Reflect.ownKeys(target);
    },
  });

  const compiled = compileWorkingProjectImage({
    files: countedFiles,
    profileId: "2.936",
    documents: latestDocs,
    fallback: baseDocs,
    history: history.capture(),
  });
  // computeResourceRevision enumerates files once; each compileProjectDocuments enumerates once.
  const compileCalls = fileEnumerations - 1;
  assert.ok(
    compileCalls <= 3,
    `expected <= 3 full compilations for 100 notes-only commits, observed ${compileCalls}`,
  );
  assert.equal(compiled.documents()["notes"], "Note revision 100");
  assert.deepEqual(
    [...openContainer(compiled.files()).getResource("logic", 1)!],
    [...originalLogic1],
  );
});
