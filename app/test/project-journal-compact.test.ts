import { buildRecordedTest } from "../src/authoring/gameRecording.ts";
import type { RecordedOperation } from "../../src/agent/recordedReplay.ts";
import { saveTests } from "../src/authoring/saveTests.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import assert from "node:assert/strict";
import { initialPlace } from "./storageFixture.ts";
import { test } from "node:test";
import { createContainer } from "../../src/container/container.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import {
  clearCachedGame,
  commitProject,
  authoringFingerprint,
  loadAuthoredGame,
  loadAuthoredGameWithHistoryLifetime,
  saveAuthoredGame,
} from "../src/project/gameStorage.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import {
  captureProjectJournal,
  decodeJournalValue,
  encodeJournalValue,
  type ProjectJournalCapture,
} from "../src/project/projectJournalCapture.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { rebuildProjectJournal } from "../src/project/projectSessionCore.ts";
import {
  claimProjectSaveJournal,
  projectSaveJournalKey,
  readProjectSaveRecoveries,
  writeProjectSaveJournal,
} from "../src/project/projectSaveJournal.ts";
import { createProjectPublication } from "../src/engine/projectPublication.ts";
import type { BootedGame } from "../src/project/gameTypes.ts";
import { createProgressOwnership } from "../src/saves/progressOwnership.ts";
import { progressWriterKey } from "../src/saves/progressWriter.ts";
import { readResumePointer } from "../src/saves/resumePointer.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { projectProgressTarget } from "../src/project/progressTarget.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import type { ProjectCommitRequest } from "../src/project/gameStorage.ts";
import { testProjectId } from "./identity.ts";
import { roomReference } from "../src/references/referenceArt.ts";
/** The Notes every project in these tests is saved with. */
const savedNotes = (key: string) => (key === "notes" ? "UNEDITED_SENTINEL" : undefined);

const records = installIndexedDbFixture();
installWebLocksFixture();
let baseData: CachedGameData;
let published: ProjectCommitRequest["data"];
const values = new Map<string, string>();
const storage = {
  get length() {
    return values.size;
  },
  key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => {
    values.set(key, value);
  },
  removeItem: (key: string) => {
    values.delete(key);
  },
} as Storage;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
const frames = new Map<number, FrameRequestCallback>();
let frame = 0;
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => {
    frames.set(++frame, callback);
    return frame;
  },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: (id: number) => frames.delete(id),
});
function journals() {
  return [...values.entries()].filter(([key]) => key.startsWith("monotio_agi.project-writes."));
}
function paint() {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) callback(0);
}
async function session(
  name: string,
  aliases = false,
  preview = false,
  catalog = false,
  options?: Partial<Parameters<typeof openProjectSession>[0]>,
) {
  values.clear();
  frames.clear();
  const documents = {
    "logic:0": "return;",
    "picture:1": Uint8Array.of(255),
    notes: "UNEDITED_SENTINEL",
    ...(aliases ? { "logic:1": "return;" } : {}),
  };
  const image = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const files = Object.fromEntries(image.files());
  if (aliases) files["LOGDIR"]!.set(files["LOGDIR"]!.slice(0, 3), 3);
  const projectId = testProjectId(name);
  await commitProject({
    projectId,
    workspaceId: "initial",
    commitId: "initial",
    expected: null,
    buildId: image.build.identity.buildId,
    documents: [],
    data: {
      title: name,
      ...(catalog
        ? {
            library: {
              version: 1 as const,
              revision: image.build.identity.revision,
              source: "catalog" as const,
              validation: { status: "ready" as const, message: "Ready" },
              catalog: { id: "example", version: "1" },
            },
          }
        : {}),
      ...(preview
        ? {
            library: {
              version: 1 as const,
              revision: image.build.identity.revision,
              source: "authored" as const,
              validation: { status: "ready" as const, message: "Ready" },
              preview: "data:image/png;base64,iVBORw0KGgo" + "A".repeat(200000),
            },
          }
        : {}),
      files,
      words: [],
      workspace: writeProjectWorkspace(documents),
    },
  });
  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  baseData = opened.data;
  return openProjectSession({
    publish: (_snapshot, data) => {
      published = data;
    },
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: name,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
    ...options,
  });
}
async function edit(
  owner: ReturnType<typeof openProjectSession>,
  content: string,
  key = "logic:0",
) {
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Message", [{ key, content }]),
    label: "Message",
    origin: "logic",
    author: "creator",
  });
}
test("journal writes coalesce on a frame and omit unedited resources and documents", async () => {
  const owner = await session("compact-content");
  await edit(owner, 'print("one"); return;');
  await edit(owner, 'print("two"); return;');
  assert.equal(
    journals().length,
    0,
    "accepted edits schedule, rather than synchronously encode a journal",
  );
  assert.equal(frames.size, 1);
  paint();
  const raw = journals()[0]![1];
  assert.ok(raw.includes("one"));
  assert.ok(raw.includes("two"));
  assert.ok(!raw.includes("UNEDITED_SENTINEL"));
  assert.ok(!raw.includes("VOL.0"));
  assert.ok(
    !raw.includes("picture:1"),
    "unedited resource content and identity are rebuilt from the base",
  );
  owner.dispose();
  const reopened = (await loadAuthoredGame(testProjectId("compact-content")))!;
  assert.equal(
    reopened.workspace!.documents.find((doc) => doc.key === "logic:0")!.content.type,
    "text",
  );
  assert.equal(reopened.projectHistory!.commits.length, 3);
  assert.equal(journals().length, 0);
});
test("closing before a reference attachment commits recovers it from the journal", async () => {
  const owner = await session("compact-reference");
  const projectId = testProjectId("compact-reference");
  const reference = roomReference(
    "ref-harbour",
    1,
    "Harbour",
    { project: projectId, revision: baseData.library!.revision },
    {
      width: 1,
      height: 1,
      rgba: Uint8Array.of(1, 2, 3, 255),
      bytes: Uint8Array.of(1),
      mime: "image/png",
    },
  );
  await owner.saveReferences((current) => [...current, reference]);
  paint();
  assert.equal(journals().length, 1);
  owner.dispose();
  const reopened = (await loadAuthoredGame(projectId))!;
  assert.deepEqual(reopened.references, [reference]);
  assert.equal(reopened.generation, baseData.generation! + 1);
  assert.equal(journals().length, 0);
});
test("the saved plan includes Launches while a LOGIC still has errors", async (t) => {
  const owner = await session("compact-plan-logic");
  t.after(() => owner.dispose());
  await edit(owner, "if (");
  const launches = { "1": { entries: [{ id: "bridge", name: "Under the bridge" }] } };
  await edit(owner, JSON.stringify({ launches }), "world");
  await owner.flush();
  const saved = (await loadAuthoredGame(baseData.projectId))!;
  assert.deepEqual(saved.authoringState?.["authoring"], {
    version: 1,
    bindings: {},
    world: { rooms: {}, facts: {}, quests: {}, launches },
  });
});
test("the plan recovers before its save commits with the exact image kept by 1.3.7, without asking the game", async () => {
  let admissions = 0;
  const owner = await session("compact-plan", false, false, false, {
    admission: {
      runToken: "plan",
      async admit() {
        admissions++;
        return { status: "unchanged", expected: null, current: null, patchGeneration: 0 };
      },
    },
  });
  const world = { rooms: {}, facts: { key: "Under the bridge" }, quests: {} };
  await edit(owner, JSON.stringify(world), "world");
  const image = owner.model.capture().documentId;
  paint();
  const capture = captured();
  owner.dispose();
  // 1.3.7 kept the full document identity of the compiled plan, even when no bytes changed.
  assert.equal(capture.image, image);
  const request = await rebuildProjectJournal(
    baseData,
    { ...capture, image },
    {
      commit: commitProject,
      fingerprint: authoringFingerprint,
    },
  );
  assert.deepEqual(request.data.authoringState?.["authoring"], { version: 1, bindings: {}, world });
  assert.equal(admissions, 0);
});
for (const { changes, saved, withPlan } of [
  { changes: "deletion", saved: true, withPlan: false },
  { changes: "deletion and plan edit", saved: true, withPlan: true },
  { changes: "addition, deletion and plan edit", saved: false, withPlan: true },
])
  test(`closing before a write commits recovers the ${changes} while a draft still uses the part`, async () => {
    const owner = await session(`compact-removal-${saved}-${withPlan}`);
    await owner.ready;
    await owner.drafts().ready;
    await edit(owner, "return;", "logic:20");
    if (saved) await owner.flush();
    const playable = published.files;
    owner.drafts().stage([{ key: "logic:8", content: "call(20); return;" }]);
    const removal = await owner.submit({
      proposal: owner.model.propose(owner.model.capture(), "Remove", [
        { key: "logic:20", content: null },
      ]),
      label: "Remove",
      origin: "agent",
      author: "agent",
    });
    assert.equal(removal.status, "diagnostics");
    const plan = JSON.stringify({ rooms: {}, facts: { mine: "typed" }, quests: {} });
    if (withPlan) await edit(owner, plan, "world");
    const cursor = owner.history.capture().cursor;
    paint();
    assert.equal(journals().length, 1);
    owner.dispose();

    const reopened = (await loadAuthoredGame(baseData.projectId))!;
    const documents = readProjectWorkspace(reopened.workspace);
    assert.equal(documents["logic:20"], undefined);
    if (withPlan) assert.equal(documents["world"], plan);
    assert.equal(reopened.projectHistory!.cursor, cursor);
    assert.deepEqual(reopened.files, playable);
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, baseData.projectId), []);
  });
test("closing before an Undo that removes a room commits recovers the accepted Undo", async () => {
  const owner = await session("compact-undone-room");
  await edit(owner, 'get.num("Room",v20);new.room.v(v20);return;', "logic:99");
  await edit(owner, "return;", "logic:254");
  assert.equal((await owner.undo())?.status, "committed");
  const cursor = owner.history.capture().cursor;
  paint();
  const capture = captured();
  owner.dispose();
  const request = await rebuildProjectJournal(baseData, capture, {
    commit: commitProject,
    fingerprint: authoringFingerprint,
  });
  assert.equal(
    request.data.workspace!.documents.find((doc) => doc.key === "logic:254"),
    undefined,
  );
  assert.equal(request.data.projectHistory!.cursor, cursor);
});
test("the recovery journal of 1.3.5 recovers an Undo with the reviews it wrote down", async () => {
  const owner = await session("compact-released-undo");
  await edit(owner, 'get.num("Room",v20);new.room.v(v20);return;', "logic:99");
  await edit(owner, "return;", "logic:254");
  assert.equal((await owner.undo())?.status, "committed");
  await edit(owner, "return;", "logic:7");
  const before = owner.history.capture().cursor;
  await owner.update(
    [
      { key: "logic:7", content: null },
      { key: "logic:2", content: "return;" },
    ],
    false,
    undefined,
    { key: "logic:7", number: 2 },
  );
  assert.equal((await owner.undo())?.status, "committed");
  assert.equal(owner.history.capture().cursor, before);
  paint();
  const capture = captured();
  const image = Object.fromEntries(owner.model.capture().lastAdmissibleBuild!.files());
  owner.dispose();
  const reviews = [
    { reviewedComputedRoomJumps: ["logic:254"] },
    { reviewedRenumbering: { key: "logic:2", number: 7 } },
  ];
  const operations = capture.operations.map((operation) =>
    operation.kind === "edit" && operation.action?.direction === "undo"
      ? { ...operation, ...reviews.shift() }
      : operation,
  );
  assert.equal(reviews.length, 0);
  const request = await rebuildProjectJournal(
    baseData,
    { ...capture, operations },
    { commit: commitProject, fingerprint: authoringFingerprint },
  );
  assert.equal(request.data.projectHistory!.cursor, before);
  assert.deepEqual(request.data.files, image);
});
test("a quota failure retains the previous recovery journal and Saving awaits IndexedDB", async () => {
  const owner = await session("compact-quota");
  await edit(owner, 'print("first"); return;');
  paint();
  assert.equal(journals().length, 1);
  const before = journals()[0]![1];
  const setItem = storage.setItem;
  storage.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  try {
    await edit(owner, 'print("latest"); return;');
    paint();
    assert.equal(journals()[0]?.[1], before);
    assert.equal(owner.saveStatus().state, "saving");
  } finally {
    storage.setItem = setItem;
    owner.dispose();
  }
});

test("Discard and exit removes the session's pending recovery journal", async () => {
  const owner = await session("compact-discard");
  await edit(owner, 'print("discarded"); return;');
  paint();
  assert.equal(journals().length, 1);
  owner.discard();
  paint();
  assert.deepEqual(journals(), []);
});

function captured(): ProjectJournalCapture {
  const envelope = JSON.parse(journals()[0]![1]) as { entries: unknown };
  return (decodeJournalValue(envelope.entries) as { capture: ProjectJournalCapture }[])[0]!.capture;
}
test("compact replay preserves invalid source, Undo/Redo and exact commit metadata after a receipt", async () => {
  const owner = await session("compact-exact");
  await edit(owner, 'print("durable"); return;');
  await owner.flush();
  await edit(owner, 'print("next"); return;');
  await edit(owner, "if (");
  await owner.undo();
  await owner.redo();
  await owner.tag("Typed");
  paint();
  const capture = captured();
  const original = {
    ...capture.identity,
    documents: owner.model
      .capture()
      .keys.map((key) => ({ key, version: owner.model.capture().version(key) })),
    data: published,
  };
  owner.dispose();
  const recovered = (await loadAuthoredGame(original.projectId))!;
  assert.equal(
    recovered.workspace!.documents.find((doc) => doc.key === "logic:0")!.content.type,
    "text",
  );
  assert.equal(recovered.projectHistory!.tags["Typed"], recovered.projectHistory!.cursor);
  assert.equal(
    (await commitProject(original)).receipt.saved.generation,
    recovered.generation,
    "recovery must reproduce the exact candidate hash",
  );
});
test("an interrupted compact receipt rebases only its unattempted successor and replays once", async () => {
  const owner = await session("compact-interrupted");
  await edit(owner, 'print("first"); return;');
  paint();
  const first = captured();
  const firstRequest = await rebuildProjectJournal(baseData, first, {
    commit: commitProject,
    fingerprint: authoringFingerprint,
  });
  const receipt = (await commitProject(firstRequest, first.hash)).receipt;
  await edit(owner, 'print("second"); return;');
  paint();
  const next = captured();
  const original = {
    ...next.identity,
    expected: receipt.saved,
    documents: owner.model
      .capture()
      .keys.map((key) => ({ key, version: owner.model.capture().version(key) })),
    data: published,
  };
  owner.dispose();
  const key = journals()[0]![0];
  writeProjectSaveJournal(storage, key, [
    { capture: first, attempted: true },
    { capture: next, attempted: false },
  ]);
  const recovered = (await loadAuthoredGame(original.projectId))!;
  assert.equal(recovered.generation, 3);
  assert.equal((await commitProject(original)).receipt.saved.generation, 3);
  assert.equal(journals().length, 0);
  assert.equal((await loadAuthoredGame(original.projectId))!.generation, 3);
});

test("ordered edited versions rebuild native packing after an aliased resource changes and Undo", async () => {
  const owner = await session("compact-alias", true);
  await edit(owner, 'print("new"); return;', "logic:1");
  await owner.undo();
  paint();
  const capture = captured();
  const original = {
    ...capture.identity,
    documents: owner.model
      .capture()
      .keys.map((key) => ({ key, version: owner.model.capture().version(key) })),
    data: published,
  };
  assert.notDeepEqual(published.files["LOGDIR"], baseData.files["LOGDIR"]);
  owner.dispose();
  const recovered = (await loadAuthoredGame(original.projectId))!;
  assert.deepEqual(recovered.files, original.data.files);
  assert.equal((await commitProject(original)).receipt.saved.generation, recovered.generation);
});
test("pagehide and hidden visibility flush a scheduled journal immediately", async () => {
  const events = new EventTarget();
  const visibility = new EventTarget();
  const descriptors = ["document", "addEventListener", "removeEventListener"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(visibility, { visibilityState: "hidden" }),
  });
  Object.defineProperty(globalThis, "addEventListener", {
    configurable: true,
    value: events.addEventListener.bind(events),
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    configurable: true,
    value: events.removeEventListener.bind(events),
  });
  const owner = await session("compact-lifecycle");
  try {
    await edit(owner, 'print("pagehide"); return;');
    assert.equal(journals().length, 0);
    events.dispatchEvent(new Event("pagehide"));
    assert.equal(journals().length, 1);
    assert.equal(frames.size, 0);
    await edit(owner, 'print("hidden"); return;');
    visibility.dispatchEvent(new Event("visibilitychange"));
    assert.ok(journals()[0]![1].includes("hidden"));
    assert.equal(frames.size, 0);
  } finally {
    owner.dispose();
    for (const [key, descriptor] of descriptors)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
  }
});
test("a stale compact journal retains its bytes and leaves another tab's project intact", async () => {
  const owner = await session("compact-stale");
  await edit(owner, 'print("unsaved"); return;');
  paint();
  const capture = captured();
  owner.dispose();
  const [key, raw] = journals()[0]!;
  await commitProject({
    ...capture.identity,
    expected: capture.base,
    commitId: "other-tab",
    documents: [],
    data: { ...baseData, title: "Other tab" },
  });
  const recovered = (await loadAuthoredGame(capture.base.projectId))!;
  assert.equal(recovered.title, "Other tab");
  assert.equal(storage.getItem(key), raw);
});

test("binary edits use base64 and omit an unedited library preview", async () => {
  const owner = await session("compact-binary", false, true);
  assert.ok(baseData.library!.preview);
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Color", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
    label: "Color",
    origin: "picture",
    author: "creator",
  });
  paint();
  const raw = journals()[0]![1];
  assert.ok(raw.includes('["base64","8AP/"]'));
  assert.ok(raw.length < 5000, "an unchanged preview is inherited from the durable base");
  owner.dispose();
  const saved = (await loadAuthoredGame(testProjectId("compact-binary")))!;
  assert.equal(saved.library!.preview, undefined);
  assert.deepEqual(saved.workspace!.documents.find((doc) => doc.key === "picture:1")!.content, {
    type: "bytes",
    bytes: [240, 3, 255],
  });
});

test("a catalog fork journals subsequent edits under its new owner", async () => {
  const owner = await session("compact-catalog", false, false, true);
  await edit(owner, 'print("remix"); return;');
  await owner.flush();
  await edit(owner, 'print("new owner"); return;');
  paint();
  const capture = captured();
  assert.notEqual(capture.identity.projectId, baseData.projectId);
  assert.ok(
    journals()[0]![0].startsWith(`monotio_agi.project-writes.${capture.identity.projectId}.`),
  );
  owner.dispose();
  const recovered = (await loadAuthoredGame(capture.identity.projectId))!;
  assert.equal(recovered.generation, 2);
  assert.equal(
    (
      recovered.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("new owner"); return;',
  );
});
test("journal identities order metadata keys by code point", async () => {
  const owner = await session("compact-codepoints");
  await edit(owner, "return;");
  paint();
  const capture = captured();
  const request = {
    ...capture.identity,
    documents: [],
    data: { ...published, authoringState: { "🙂": 1, "\ue000": 2 } },
  };
  const input = {
    request,
    base: baseData,
    expected: capture.base,
    openedAt: capture.openedAt,
    baseImage: capture.baseImage,
    image: capture.image,
    operations: capture.operations,
  };
  const reversed = {
    ...request,
    data: { ...request.data, authoringState: { "\ue000": 2, "🙂": 1 } },
  };
  assert.equal(
    captureProjectJournal(input).hash,
    captureProjectJournal({ ...input, request: reversed }).hash,
  );
  owner.dispose();
});

test("recovery keeps the working image when Undo returns to invalid source", async () => {
  const owner = await session("compact-invalid-base");
  const result = await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Typing", [
      { key: "logic:0", content: "if (" },
    ]),
    label: "Typing",
    origin: "logic",
    author: "creator",
  });
  assert.equal(result.status, "diagnostics");
  await edit(owner, 'print("working"); return;');
  await owner.undo();
  await owner.flush();
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Notes", [
      { key: "notes", content: "Still typing" },
    ]),
    label: "Notes",
    origin: "logic",
    author: "creator",
  });
  paint();
  const capture = captured();
  const original = {
    ...capture.identity,
    documents: owner.model
      .capture()
      .keys.map((key) => ({ key, version: owner.model.capture().version(key) })),
    data: published,
  };
  owner.dispose();
  const recovered = (await loadAuthoredGame(original.projectId))!;
  assert.deepEqual(recovered.files, original.data.files);
  assert.equal((await commitProject(original)).receipt.saved.generation, recovered.generation);
});

test("recovery uses native documents for initial source errors before History exists", async () => {
  const initial = await session("compact-initial-error");
  initial.dispose();
  await saveAuthoredGame(baseData.projectId, {
    ...baseData,
    workspace: writeProjectWorkspace({ "logic:0": "if (", "picture:1": Uint8Array.of(255) }),
  });
  const opened = (await loadAuthoredGameWithHistoryLifetime(baseData.projectId))!;
  assert.equal(opened.data.projectHistory, undefined);
  const owner = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: "initial-error",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Typing", [
      { key: "logic:0", content: "if (isset(" },
    ]),
    label: "Typing",
    origin: "logic",
    author: "creator",
  });
  paint();
  owner.dispose();
  const recovered = (await loadAuthoredGame(opened.data.projectId))!;
  assert.deepEqual(recovered.files, opened.data.files);
  assert.equal(
    (
      recovered.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    "if (isset(",
  );
});

test("a session publishes no journal or accepted image before its lock is acquired", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  let acquire!: () => Promise<void>;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request(_name: string, callback: () => Promise<void>) {
          return new Promise<void>((resolve) => {
            acquire = async () => {
              await callback();
              resolve();
            };
          });
        },
      },
    },
  });
  const owner = await session("session-lock-ready");
  const before = owner.model.capture().documentId;
  const editing = edit(owner, 'print("Acquired"); return;');
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    paint();
    assert.equal(journals().length, 0);
    assert.equal(owner.model.capture().documentId, before);
    const holding = acquire();
    assert.equal(await owner.ready, true);
    await editing;
    paint();
    assert.equal(journals().length, 1);
    owner.dispose();
    await holding;
  } finally {
    owner.dispose();
    Object.defineProperty(globalThis, "navigator", descriptor);
  }
});

test("a project without Web Locks opens read-only and retains accepted content", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  const owner = await session("locks-unavailable");
  try {
    assert.equal(await owner.ready, false);
    await assert.rejects(edit(owner, "Changed"));
    assert.equal(owner.saveStatus().state, "conflict");
    assert.equal(owner.model.capture().read("notes")!.content, "UNEDITED_SENTINEL");
    paint();
    owner.dispose();
    assert.equal(journals().length, 0);
  } finally {
    owner.dispose();
    Object.defineProperty(globalThis, "navigator", descriptor);
  }
});

test("closing before room generation and its room edit commit replays the setting before admission", async () => {
  const owner = await session("compact-room-setting");
  await owner.setRoomGeneration(true);
  await edit(owner, "new.room(9); return;");
  assert.deepEqual(owner.capture().diagnostics, []);
  paint();
  const capture = captured();
  owner.dispose();
  const request = await rebuildProjectJournal(baseData, capture, {
    commit: commitProject,
    fingerprint: authoringFingerprint,
  });
  assert.equal(request.data.roomGeneration, true);
  assert.equal(
    request.data.workspace!.documents.find((doc) => doc.key === "logic:0")!.content.type,
    "text",
  );
  assert.equal(request.buildId, owner.model.capture().lastAdmissibleBuild!.identity.buildId);
});

test("pagehide carries a recorded test and its setup image before its write commits", async () => {
  const events = new EventTarget();
  const descriptors = ["document", "addEventListener", "removeEventListener"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.defineProperty(globalThis, "addEventListener", {
    configurable: true,
    value: events.addEventListener.bind(events),
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    configurable: true,
    value: events.removeEventListener.bind(events),
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), { visibilityState: "visible" }),
  });
  const owner = await session("recorded-pagehide");
  try {
    const engine = new Engine(
      createContainer(),
      {
        print() {},
        displayAt() {},
        statusLine() {},
        takeInputLine: () => null,
        takeKeys: () => [],
      },
      new Map(),
    );
    engine.vars[0] = 1;
    const image = Buffer.from(engine.serialize()).toString("base64");
    const operations = Array.from({ length: 4864 }, (): RecordedOperation => [
      "tick",
      [
        ["line", null],
        ["keys", []],
      ],
    ]);
    const start = { room: 1, vars: [...engine.vars], flags: [...engine.flags], inventory: [] };
    const recorded = buildRecordedTest(
      "recorded",
      {
        start: { image, cycle: 0, state: start, replayState: engine.captureReplayState(true) },
        operations,
        events: [],
        printed: [],
        endState: start,
        endCycle: 4864,
        tainted: null,
      },
      [],
    );
    assert.equal(JSON.stringify(operations).length, 179969);
    // A capture is accepted before the writer starts its asynchronous storage work.
    const flush = owner.flush;
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    owner.flush = async () => {
      entered.resolve();
      await held.promise;
      return flush();
    };
    const saving = saveTests(owner, {
      kind: "merge",
      tests: [recorded],
    });
    await entered.promise;
    assert.equal(journals().length, 0);
    events.dispatchEvent(new Event("pagehide"));
    const capture = captured();
    const request = await rebuildProjectJournal(baseData, capture, {
      fingerprint: authoringFingerprint,
      commit: commitProject,
    });
    assert.ok(request);
    const tests = JSON.parse(new TextDecoder().decode(request.data.files["TESTS.JSON"]!));
    assert.equal(tests.tests[0].name, "recorded");
    assert.equal(tests.tests[0].setup.image, image);
    assert.equal(tests.tests[0].setup.replay, (recorded["setup"] as { replay: string }).replay);
    held.resolve();
    await saving;
  } finally {
    owner.dispose();
    for (const [key, descriptor] of descriptors)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
  }
});

for (const order of ["catalog-then-remix", "remix-then-catalog"] as const)
  test(`catalog-fork crash with both journal keys recovers the in-flight successor once (${order})`, async () => {
    const forkEntered = Promise.withResolvers<void>();
    const releaseFork = Promise.withResolvers<void>();
    let remixId: string | undefined;
    let sawDestWriteWhileOldPresent = false;
    let crashedValues: Map<string, string> | undefined;
    const name = `compact-fork-both-${order}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const origSetItem = storage.setItem;
    const owner = await session(name, false, false, true, {
      async forked(forkedData) {
        remixId = forkedData.projectId;
        forkEntered.resolve();
        await releaseFork.promise;
      },
      saved() {
        owner.dispose();
      },
    });
    const remixesBefore = [...records.keys()].filter(
      (key) => typeof key === "string" && key.startsWith("remix-"),
    );
    storage.setItem = (key: string, value: string) => {
      origSetItem(key, value);
      if (key.startsWith("monotio_agi.project-writes.remix-") && crashedValues === undefined) {
        sawDestWriteWhileOldPresent = values.has(oldKey);
        crashedValues = new Map(values);
      }
    };
    try {
      await edit(owner, 'print("first"); return;');
      const flushing = owner.flush();
      await forkEntered.promise;
      await edit(owner, 'print("successor"); return;');
      paint();
      releaseFork.resolve();
      await flushing.catch(() => {});
    } finally {
      storage.setItem = origSetItem;
      owner.dispose();
    }
    assert.ok(remixId, "expected catalog fork to create a remix");
    const newKey = projectSaveJournalKey(remixId as never, name);
    assert.equal(
      sawDestWriteWhileOldPresent,
      true,
      "destination journal must be written before the old catalog journal is removed",
    );
    assert.ok(crashedValues?.has(oldKey), "crashed snapshot must contain the old catalog key");
    assert.ok(
      crashedValues?.has(newKey),
      "crashed snapshot must contain the destination remix key",
    );

    // Simulate abrupt tab closure right after destination persistence and before old-key removal.
    values.clear();
    for (const [k, v] of crashedValues!) values.set(k, v);

    let catalog!: CachedGameData;
    let remix!: CachedGameData;
    if (order === "catalog-then-remix") {
      catalog = (await loadAuthoredGame(catalogId))!;
      remix = (await loadAuthoredGame(remixId as never))!;
    } else {
      remix = (await loadAuthoredGame(remixId as never))!;
      catalog = (await loadAuthoredGame(catalogId))!;
    }
    const createdRemixes = [...records.keys()].filter(
      (key) => typeof key === "string" && key.startsWith("remix-") && !remixesBefore.includes(key),
    );
    assert.deepEqual(createdRemixes, [remixId], "exactly one remix must exist");
    assert.equal(remix.generation, 2);
    assert.equal(
      (
        remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      'print("successor"); return;',
    );
    assert.equal(catalog.generation, 1);
    assert.equal(catalog.library?.source, "catalog");
    assert.equal(
      (
        catalog.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      "return;",
    );
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
  });

for (const mode of ["close-while-held", "release-while-open"] as const)
  test(`second tab holding destination lock keeps old catalog journal authoritative (${mode})`, async () => {
    const events = new EventTarget();
    const descriptors = ["document", "addEventListener", "removeEventListener"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    Object.defineProperty(globalThis, "addEventListener", {
      configurable: true,
      value: events.addEventListener.bind(events),
    });
    Object.defineProperty(globalThis, "removeEventListener", {
      configurable: true,
      value: events.removeEventListener.bind(events),
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: Object.assign(new EventTarget(), { visibilityState: "visible" }),
    });
    const name = `compact-fork-lock-${mode}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const owner = await session(name, false, false, true);
    let secondTab: ReturnType<typeof claimProjectSaveJournal> | undefined;
    try {
      await edit(owner, 'print("first"); return;');
      paint();
      const remixId = captured().identity.projectId;
      const newKey = projectSaveJournalKey(remixId, name);
      secondTab = claimProjectSaveJournal(newKey);
      assert.equal(await secondTab.ready, true);

      const destinationRequested = Promise.withResolvers<void>();
      const locks = navigator.locks;
      const origRequest = locks.request.bind(locks);
      locks.request = ((lockName: string, ...rest: unknown[]) => {
        if (lockName === newKey) destinationRequested.resolve();
        return (origRequest as (...args: unknown[]) => Promise<unknown>)(lockName, ...rest);
      }) as typeof locks.request;
      let flushing!: Promise<void>;
      try {
        flushing = owner.flush();
        await destinationRequested.promise;
      } finally {
        locks.request = origRequest;
      }
      assert.ok(records.has(remixId), "first fork commit should have landed in IndexedDB");

      await edit(owner, 'print("during-lock-wait"); return;');
      events.dispatchEvent(new Event("pagehide"));
      assert.ok(
        values.get(oldKey)?.includes("during-lock-wait"),
        "pagehide must persist accepted edits synchronously under the still-owned catalog key",
      );
      assert.equal(values.has(newKey), false);

      if (mode === "close-while-held") {
        owner.dispose();
        await flushing.catch(() => {});
        assert.ok(
          values.get(oldKey)?.includes("during-lock-wait"),
          "disposing while blocked on destination lock must keep the old journal intact",
        );
        secondTab.release();
        secondTab = undefined;
      } else {
        secondTab.release();
        secondTab = undefined;
        await flushing;
        owner.dispose();
      }

      const catalog = (await loadAuthoredGame(catalogId))!;
      const remix = (await loadAuthoredGame(remixId))!;
      assert.equal(remix.generation, 2);
      assert.equal(
        (
          remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
            text: string;
          }
        ).text,
        'print("during-lock-wait"); return;',
      );
      assert.equal(catalog.generation, 1);
      assert.equal(catalog.library?.source, "catalog");
      assert.deepEqual(journals(), []);
    } finally {
      secondTab?.release();
      owner.dispose();
      for (const [key, descriptor] of descriptors)
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
  });

test("destination quota failure during catalog-fork handoff retains the old journal without data loss", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-quota";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  const origSetItem = storage.setItem;
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
    saved() {
      owner.dispose();
    },
  });
  storage.setItem = (key: string, value: string) => {
    if (key.startsWith("monotio_agi.project-writes.remix-"))
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    origSetItem(key, value);
  };
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("survives-quota"); return;');
    // Deliberately do not paint before handoff: handoff must keep the successor safe under oldKey.
    releaseFork.resolve();
    await flushing.catch(() => {});
  } finally {
    storage.setItem = origSetItem;
    owner.dispose();
  }
  assert.ok(remixId);
  const newKey = projectSaveJournalKey(remixId as never, name);
  assert.equal(values.has(newKey), false);
  assert.ok(
    values.get(oldKey)?.includes("survives-quota"),
    "old journal must survive destination quota failure with the latest successor edit",
  );
  const catalog = (await loadAuthoredGame(catalogId))!;
  const remix = (await loadAuthoredGame(remixId as never))!;
  assert.equal(remix.generation, 2);
  assert.equal(
    (
      remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("survives-quota"); return;',
  );
  assert.equal(catalog.generation, 1);
  assert.deepEqual(journals(), []);
});

test("session disposal during forked() neither deletes journals nor publishes into a replacement", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-dispose";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  let remixId: string | undefined;
  let savedCalls = 0;
  const owner1 = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
    saved() {
      savedCalls++;
    },
  });
  let owner2: ReturnType<typeof openProjectSession> | undefined;
  try {
    await edit(owner1, 'print("first"); return;');
    const flushing = owner1.flush();
    await forkEntered.promise;
    await edit(owner1, 'print("disposed-during-forked"); return;');
    const opened = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
    owner2 = openProjectSession({
      data: opened.data,
      lifetime: opened.lifetime!,
      admission: {
        runToken: `${name}-replacement`,
        admit: async () => ({
          status: "committed",
          expected: null,
          current: null,
          patchGeneration: 1,
        }),
      },
    });
    assert.equal(owner1.closed, true);
    assert.equal(owner2.closed, false);
    releaseFork.resolve();
    await flushing.catch(() => {});
    assert.equal(savedCalls, 0, "disposed session must not fire saved() after forked() resumes");
    assert.ok(
      values.get(oldKey)?.includes("disposed-during-forked"),
      "disposed session must not delete its old journal after forked() resumes",
    );
    assert.equal(owner2.closed, false);
  } finally {
    owner2?.dispose();
    owner1.dispose();
  }
  assert.ok(remixId);
  const catalog = (await loadAuthoredGame(catalogId))!;
  const remix = (await loadAuthoredGame(remixId as never))!;
  assert.equal(remix.generation, 2);
  assert.equal(
    (
      remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("disposed-during-forked"); return;',
  );
  assert.equal(catalog.generation, 1);
  assert.deepEqual(journals(), []);
});

test("project publication fences forked() progress acquisition against game replacement", async () => {
  values.clear();
  const lockGate = Promise.withResolvers<void>();
  const lockEntered = Promise.withResolvers<void>();
  const notices: boolean[] = [];
  const ownership = createProgressOwnership({
    storage,
    owner: "tab-1",
    lock: async (_locator, action) => {
      lockEntered.resolve();
      await lockGate.promise;
      return action();
    },
    changed: (lost) => notices.push(lost),
  });
  const catalogId = testProjectId("pub-fence-catalog");
  const remixId = testProjectId("pub-fence-remix");
  const remixLifetime = crypto.randomUUID();
  const files = Object.fromEntries(
    compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents: { "logic:0": "return;" },
      profileId: "2.936",
    }).files(),
  );
  let activeGame: BootedGame = {
    installed: false,
    folder: "test",
    projectId: catalogId,
    title: "Catalog",
    authoredGame: {
      projectId: catalogId,
      title: "Catalog",
      authoredAt: "",
      files,
      words: [],
    },
    historyLifetime: crypto.randomUUID(),
    revision: "a".repeat(64) as never,
    files,
    words: [],
  };
  let flushes = 0;
  const state = { copyCreated: null, patchTick: 0, profile: null, status: "" };
  const callbacks = createProjectPublication({
    getGame: () => activeGame,
    setGame: (next) => {
      activeGame = next;
    },
    current: () => true,
    state,
    progressOwnership: ownership,
    autosaveController: {
      reset() {},
      async flushAutosave() {
        flushes++;
        return true;
      },
    },
    hook: { autosave: 0 },
    publishHook() {},
    useGameFiles() {},
    admitted() {},
  });
  // Trigger nativeRevision so forked() takes the !retainRuntime progress-acquisition path.
  callbacks.publish(
    {
      lastAdmissibleBuild: { identity: { revision: "b".repeat(64) as never } },
    } as never,
    { title: "Catalog", files, words: [] },
    { status: "committed", expected: null, current: null, patchGeneration: 1 },
    false,
    false,
  );
  const ticksBeforeFork = state.patchTick;
  const forking = callbacks.forked(
    {
      projectId: remixId,
      title: "Catalog Remix",
      authoredAt: "",
      files,
      words: [],
    },
    remixLifetime,
  );
  await lockEntered.promise;
  // Simulate a replacement game taking over while progress acquisition awaits.
  activeGame = { ...activeGame, projectId: testProjectId("replacement-game") };
  lockGate.resolve();
  await forking;
  const remixTarget = projectProgressTarget(remixId, "b".repeat(64) as never, remixLifetime)!;
  assert.equal(flushes, 0, "stale forked() must not flush autosave into a replacement game");
  assert.equal(
    ownership.generation(),
    undefined,
    "stale forked() must not claim progress generation after replacement",
  );
  assert.equal(
    storage.getItem(progressWriterKey(remixTarget.locator)),
    null,
    "stale forked() must not leave a physical progress writer record",
  );
  assert.deepEqual(
    notices.filter((lost) => !lost),
    [],
    "stale forked() must not notify changed(false) to a replacement worker",
  );
  assert.equal(
    readResumePointer(storage),
    null,
    "stale forked() must not write a resume pointer after replacement",
  );
  assert.equal(
    state.patchTick,
    ticksBeforeFork,
    "stale forked() must not bump ticks after replacement",
  );
});

test("project publication fences publish() progress acquisition against game replacement", async () => {
  values.clear();
  const lockGate = Promise.withResolvers<void>();
  const lockEntered = Promise.withResolvers<void>();
  const notices: boolean[] = [];
  const ownership = createProgressOwnership({
    storage,
    owner: "tab-1",
    lock: async (_locator, action) => {
      lockEntered.resolve();
      await lockGate.promise;
      return action();
    },
    changed: (lost) => notices.push(lost),
  });
  const catalogId = testProjectId("pub-fence-publish-catalog");
  const remixId = testProjectId("pub-fence-publish-remix");
  const remixLifetime = crypto.randomUUID();
  const files = Object.fromEntries(
    compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents: { "logic:0": "return;" },
      profileId: "2.936",
    }).files(),
  );
  let activeGame: BootedGame = {
    installed: false,
    folder: "test",
    projectId: catalogId,
    title: "Catalog",
    authoredGame: {
      projectId: catalogId,
      title: "Catalog",
      authoredAt: "",
      files,
      words: [],
    },
    historyLifetime: crypto.randomUUID(),
    revision: "a".repeat(64) as never,
    files,
    words: [],
  };
  let flushes = 0;
  const state = { copyCreated: null, patchTick: 0, profile: null, status: "" };
  const callbacks = createProjectPublication({
    getGame: () => activeGame,
    setGame: (next) => {
      activeGame = next;
    },
    current: () => true,
    state,
    progressOwnership: ownership,
    autosaveController: {
      reset() {},
      async flushAutosave() {
        flushes++;
        return true;
      },
    },
    hook: { autosave: 0 },
    publishHook() {},
    useGameFiles() {},
    admitted() {},
  });
  // First fork is document-only so retainedProgressTarget is set and publish() acquires progress.
  await callbacks.forked(
    {
      projectId: remixId,
      title: "Catalog Remix",
      authoredAt: "",
      files,
      words: [],
    },
    remixLifetime,
  );
  callbacks.publish(
    {
      lastAdmissibleBuild: { identity: { revision: "c".repeat(64) as never } },
    } as never,
    { title: "Catalog Remix", files, words: [] },
    { status: "committed", expected: null, current: null, patchGeneration: 1 },
    false,
    false,
  );
  await lockEntered.promise;
  activeGame = { ...activeGame, projectId: testProjectId("replacement-after-publish") };
  lockGate.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const remixTarget = projectProgressTarget(remixId, "c".repeat(64) as never, remixLifetime)!;
  assert.equal(flushes, 0);
  assert.equal(ownership.generation(), undefined);
  assert.equal(storage.getItem(progressWriterKey(remixTarget.locator)), null);
  assert.deepEqual(
    notices.filter((lost) => !lost),
    [],
  );
  assert.equal(readResumePointer(storage), null);
});

test("dirty part drafts transfer explicit project and lifetime ownership on catalog fork", async () => {
  const name = "compact-fork-dirty-drafts";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
  });
  const catalogDraftKey = `part-drafts/${catalogId}/notes`;
  const catalogDraftRetired = Promise.withResolvers<void>();
  const origDelete = records.delete.bind(records);
  records.delete = (key: IDBValidKey) => {
    const deleted = origDelete(key);
    if (key === catalogDraftKey) catalogDraftRetired.resolve();
    return deleted;
  };
  try {
    await owner.drafts().ready;
    owner.drafts().stage([{ key: "notes", content: "dirty draft across fork" }]);
    await owner.drafts().flush();
    await edit(owner, 'print("forked-with-drafts"); return;');
    await owner.flush();
    assert.ok(remixId);
    assert.deepEqual(owner.drafts().changes(), [
      { key: "notes", content: "dirty draft across fork" },
    ]);
    await owner.drafts().flush();
    await catalogDraftRetired.promise;
  } finally {
    records.delete = origDelete;
    owner.dispose();
  }

  const reopenedRemixData = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
  const reopenedRemix = openProjectSession({
    data: reopenedRemixData.data,
    lifetime: reopenedRemixData.lifetime!,
    admission: {
      runToken: `${name}-remix-reopen`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  const reopenedCatalogData = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
  const reopenedCatalog = openProjectSession({
    data: reopenedCatalogData.data,
    lifetime: reopenedCatalogData.lifetime!,
    admission: {
      runToken: `${name}-catalog-reopen`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  try {
    await reopenedRemix.drafts().ready;
    await reopenedCatalog.drafts().ready;
    assert.deepEqual(
      reopenedRemix.drafts().changes(),
      [{ key: "notes", content: "dirty draft across fork" }],
      "reopening the remix must recover the transferred dirty draft",
    );
    assert.deepEqual(
      reopenedCatalog.drafts().changes(),
      [],
      "the untouched catalog must not retain the remix's dirty draft",
    );
  } finally {
    reopenedRemix.dispose();
    reopenedCatalog.dispose();
  }
});

for (const order of ["catalog-then-remix", "remix-then-catalog"] as const)
  test(`superseded unpainted successor during catalog-fork handoff recovers canonically with both keys (${order})`, async () => {
    const forkEntered = Promise.withResolvers<void>();
    const releaseFork = Promise.withResolvers<void>();
    let remixId: string | undefined;
    let crashedValues: Map<string, string> | undefined;
    const name = `compact-fork-superseded-${order}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const origSetItem = storage.setItem;
    const owner = await session(name, false, false, true, {
      async forked(forkedData) {
        remixId = forkedData.projectId;
        forkEntered.resolve();
        await releaseFork.promise;
      },
      saved() {
        owner.dispose();
      },
    });
    storage.setItem = (key: string, value: string) => {
      origSetItem(key, value);
      if (key.startsWith("monotio_agi.project-writes.remix-") && crashedValues === undefined)
        crashedValues = new Map(values);
    };
    try {
      await edit(owner, 'print("first"); return;');
      const flushing = owner.flush();
      await forkEntered.promise;
      // Paint E2 to oldKey, then supersede it with unpainted E3 before handoff finishes.
      await edit(owner, 'print("second"); return;');
      paint();
      assert.ok(values.get(oldKey)?.includes("second"));
      await edit(owner, 'print("third"); return;');
      releaseFork.resolve();
      await flushing.catch(() => {});
    } finally {
      storage.setItem = origSetItem;
      owner.dispose();
    }
    assert.ok(remixId);
    const newKey = projectSaveJournalKey(remixId as never, name);
    assert.ok(crashedValues?.has(oldKey));
    assert.ok(crashedValues?.has(newKey));
    values.clear();
    for (const [k, v] of crashedValues!) values.set(k, v);

    let catalog!: CachedGameData;
    let remix!: CachedGameData;
    if (order === "catalog-then-remix") {
      catalog = (await loadAuthoredGame(catalogId))!;
      remix = (await loadAuthoredGame(remixId as never))!;
    } else {
      remix = (await loadAuthoredGame(remixId as never))!;
      catalog = (await loadAuthoredGame(catalogId))!;
    }
    assert.equal(remix.generation, 2);
    assert.equal(
      (
        remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      'print("third"); return;',
    );
    assert.equal(catalog.generation, 1);
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
  });

test("destination quota failure retires the retained old catalog journal once IndexedDB commits the successor", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-quota-retire";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  const origSetItem = storage.setItem;
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  storage.setItem = (key: string, value: string) => {
    if (key.startsWith("monotio_agi.project-writes.remix-"))
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    origSetItem(key, value);
  };
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("committed-after-quota"); return;');
    releaseFork.resolve();
    await flushing;
    assert.equal(values.has(oldKey), false, "old journal must retire once successor is durable");
    assert.deepEqual(journals(), []);
  } finally {
    storage.setItem = origSetItem;
    owner.dispose();
  }
  assert.ok(remixId);
  const remix = (await loadAuthoredGame(remixId as never))!;
  assert.equal(remix.generation, 2);
  assert.equal(
    (
      remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("committed-after-quota"); return;',
  );
  assert.equal((await loadAuthoredGame(catalogId))!.generation, 1);
});

test("a stopped session handles an in-flight durable receipt cleanly without leaking pendingChanges", async () => {
  const writeEntered = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  let savedCalls = 0;
  let requestRef!: ProjectCommitRequest;
  const owner = await session("compact-stopped-receipt", false, false, false, {
    async write(request) {
      requestRef = request;
      writeEntered.resolve();
      await releaseWrite.promise;
      return (await commitProject(request)).receipt;
    },
    saved() {
      savedCalls++;
    },
  });
  try {
    await edit(owner, 'print("in-flight"); return;');
    const flushing = owner.flush();
    await writeEntered.promise;
    assert.equal(owner.pendingChanges, true);
    owner.stopWrites("stale");
    releaseWrite.resolve();
    await flushing.catch(() => {});
    assert.equal(savedCalls, 0);
    assert.equal(owner.saveStatus().state, "conflict");
    assert.equal(
      owner.pendingChanges,
      false,
      "durable receipt clears the in-flight capture when no unattempted successor remains",
    );
    assert.ok(requestRef);
  } finally {
    owner.dispose();
  }
});

test("deleting a forked remix invalidates its pending catalog journal chain instead of recreating it", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-delete-remix";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("successor-after-delete"); return;');
    owner.dispose();
    releaseFork.resolve();
    await flushing.catch(() => {});
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);
  await clearCachedGame(remixId as never);
  assert.equal(await loadAuthoredGame(remixId as never), null);
  const catalog = (await loadAuthoredGame(catalogId))!;
  assert.equal(catalog.generation, 1);
  assert.equal(
    await loadAuthoredGame(remixId as never),
    null,
    "opening the catalog must not recreate a deleted remix from a dependent successor",
  );
  assert.deepEqual(journals(), []);
});

for (const order of ["catalog-then-remix", "remix-then-catalog"] as const)
  test(`failed quota paint of edit 3 followed by storage recovery keeps both keys aligned (${order})`, async () => {
    const forkEntered = Promise.withResolvers<void>();
    const releaseFork = Promise.withResolvers<void>();
    const name = `compact-fork-quota-edit3-${order}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const origSetItem = storage.setItem;
    let remixId: string | undefined;
    let crashedValues: Map<string, string> | undefined;
    const owner = await session(name, false, false, true, {
      async forked(forkedData) {
        remixId = forkedData.projectId;
        forkEntered.resolve();
        await releaseFork.promise;
      },
      saved() {
        owner.dispose();
      },
    });
    try {
      await edit(owner, 'print("edit-1"); return;');
      const flushing = owner.flush();
      await forkEntered.promise;
      await edit(owner, 'print("edit-2"); return;');
      paint();
      assert.ok(values.get(oldKey)?.includes("edit-2"));

      // Force quota failure while painting edit 3, then restore storage before handoff.
      storage.setItem = () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      };
      await edit(owner, 'print("edit-3"); return;');
      paint();
      assert.ok(values.get(oldKey)?.includes("edit-2"));
      assert.equal(values.get(oldKey)?.includes("edit-3"), false);

      storage.setItem = (key: string, value: string) => {
        origSetItem(key, value);
        if (key.startsWith("monotio_agi.project-writes.remix-") && crashedValues === undefined)
          crashedValues = new Map(values);
      };
      releaseFork.resolve();
      await flushing.catch(() => {});
    } finally {
      storage.setItem = origSetItem;
      owner.dispose();
    }
    assert.ok(remixId);
    const newKey = projectSaveJournalKey(remixId as never, name);
    assert.ok(crashedValues?.has(oldKey));
    assert.ok(crashedValues?.has(newKey));
    values.clear();
    for (const [k, v] of crashedValues!) values.set(k, v);

    let catalog!: CachedGameData;
    let remix!: CachedGameData;
    if (order === "catalog-then-remix") {
      catalog = (await loadAuthoredGame(catalogId))!;
      remix = (await loadAuthoredGame(remixId as never))!;
    } else {
      remix = (await loadAuthoredGame(remixId as never))!;
      catalog = (await loadAuthoredGame(catalogId))!;
    }
    assert.equal(remix.generation, 2);
    assert.equal(
      (
        remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      'print("edit-3"); return;',
    );
    assert.equal(catalog.generation, 1);
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
  });

test("failed getItem(oldKey) during catalog-fork handoff retains catalog lock ownership instead of treating it as absent", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-getitem-fail";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  const origGetItem = storage.getItem;
  let remixId: string | undefined;
  let failOldRead = false;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  storage.getItem = (key: string) => {
    if (failOldRead && key === oldKey) throw new Error("Transient storage read error");
    return origGetItem(key);
  };
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    failOldRead = true;
    releaseFork.resolve();
    await flushing;
    // While the old journal read failed, the catalog lock must still be held rather than dropped.
    let acquiredWhileHeld = false;
    await navigator.locks.request(oldKey, { ifAvailable: true }, (lock) => {
      acquiredWhileHeld = lock !== null;
    });
    assert.equal(
      acquiredWhileHeld,
      false,
      "catalog lock must stay held while oldKey state is unknown",
    );
    // Once reads recover and a later persist succeeds, the retained oldKey retires and releases the lock.
    failOldRead = false;
    await edit(owner, 'print("after-read-recovery"); return;');
    await owner.flush();
    assert.equal(values.has(oldKey), false);
    let acquiredAfterRetire = false;
    await navigator.locks.request(oldKey, { ifAvailable: true }, (lock) => {
      acquiredAfterRetire = lock !== null;
    });
    assert.equal(acquiredAfterRetire, true);
  } finally {
    storage.getItem = origGetItem;
    owner.dispose();
  }
  assert.ok(remixId);
});

test("opening only the remix discovers and recovers a pending catalog journal before admitting writes", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-remix-only";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("pending-in-catalog"); return;');
    owner.dispose();
    releaseFork.resolve();
    await flushing.catch(() => {});
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);
  // Open ONLY the remix (never opening the catalog first).
  const remixOpened = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
  assert.equal(remixOpened.data.generation, 2);
  assert.equal(
    (
      remixOpened.data.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("pending-in-catalog"); return;',
  );
  assert.deepEqual(journals(), []);

  // Save an unrelated note on the remix, then open the catalog — zero conflicts.
  const remixSession = openProjectSession({
    data: remixOpened.data,
    lifetime: remixOpened.lifetime!,
    admission: {
      runToken: `${name}-remix-next`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  try {
    await edit(remixSession, "after remix reopen", "notes");
    await remixSession.flush();
  } finally {
    remixSession.dispose();
  }
  const catalog = (await loadAuthoredGame(catalogId))!;
  assert.equal(catalog.generation, 1);
  assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
  assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
});

for (const order of ["catalog-then-remix", "remix-then-catalog"] as const)
  test(`rebasing a successor that removes a fork-added reference matches live saving (${order})`, async () => {
    const forkEntered = Promise.withResolvers<void>();
    const releaseFork = Promise.withResolvers<void>();
    const name = `compact-fork-ref-revert-${order}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const origSetItem = storage.setItem;
    let remixId: string | undefined;
    let crashedValues: Map<string, string> | undefined;

    // Seed catalog with explicit references: [] so reverting returns to base value.
    const initial = await session(name, false, false, true);
    initial.dispose();
    await saveAuthoredGame(catalogId, { ...baseData, references: [] });
    const opened = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
    const ref = roomReference(
      "ref-1",
      1,
      "Dock",
      { project: catalogId, revision: opened.data.library!.revision },
      {
        width: 1,
        height: 1,
        rgba: Uint8Array.of(1, 2, 3, 255),
        bytes: Uint8Array.of(1),
        mime: "image/png",
      },
    );
    const owner = openProjectSession({
      data: opened.data,
      lifetime: opened.lifetime!,
      admission: {
        runToken: name,
        admit: async () => ({
          status: "committed",
          expected: null,
          current: null,
          patchGeneration: 1,
        }),
      },
      async forked(forkedData) {
        remixId = forkedData.projectId;
        forkEntered.resolve();
        await releaseFork.promise;
      },
      saved() {
        owner.dispose();
      },
    });
    storage.setItem = (key: string, value: string) => {
      origSetItem(key, value);
      if (key.startsWith("monotio_agi.project-writes.remix-") && crashedValues === undefined)
        crashedValues = new Map(values);
    };
    try {
      await owner.saveReferences(() => [ref]);
      const flushing = owner.flush();
      await forkEntered.promise;
      await owner.saveReferences(() => []);
      paint();
      releaseFork.resolve();
      await flushing.catch(() => {});
    } finally {
      storage.setItem = origSetItem;
      owner.dispose();
    }
    assert.ok(remixId);
    const newKey = projectSaveJournalKey(remixId as never, name);
    assert.ok(crashedValues?.has(oldKey));
    assert.ok(crashedValues?.has(newKey));
    values.clear();
    for (const [k, v] of crashedValues!) values.set(k, v);

    let remix!: CachedGameData;
    if (order === "catalog-then-remix") {
      await loadAuthoredGame(catalogId);
      remix = (await loadAuthoredGame(remixId as never))!;
    } else {
      remix = (await loadAuthoredGame(remixId as never))!;
      await loadAuthoredGame(catalogId);
    }
    assert.equal(remix.generation, 2);
    assert.deepEqual(
      remix.references,
      [],
      "crash recovery must preserve the successor's removal of the fork-added reference",
    );
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
  });

test("stopWrites() immediately after accepting a successor persists the complete chain before marking recovery", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-stopwrites-chain";
  const catalogId = testProjectId(name);
  const owner = await session(name, false, false, true, {
    async forked() {
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("unpainted-before-stop"); return;');
    // Immediately stopWrites() before any frame paint runs.
    owner.stopWrites("stale");
    releaseFork.resolve();
    await flushing.catch(() => {});
    const recoveries = readProjectSaveRecoveries(storage, catalogId);
    assert.equal(recoveries.length, 1);
    assert.ok(
      recoveries[0]!.raw.includes("first") && recoveries[0]!.raw.includes("unpainted-before-stop"),
      "recovery download must keep both predecessor and unpainted successor",
    );
  } finally {
    owner.dispose();
  }
});

test("invalidating current() during forked() then disposing preserves the full recovery chain", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-current-false";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  let isCurrent = true;
  const owner = await session(name, false, false, true, {
    current: () => isCurrent,
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("after-current-false"); return;');
    isCurrent = false;
    releaseFork.resolve();
    await flushing.catch(() => {});
    owner.dispose();
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);
  const remix = (await loadAuthoredGame(remixId as never))!;
  assert.equal(remix.generation, 2);
  assert.equal(
    (
      remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("after-current-false"); return;',
  );
  assert.deepEqual(journals(), []);
  assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
  assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
});

test("fork completion preserves newer mutable session settings like roomGeneration", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-roomgen-setting";
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await owner.setRoomGeneration(true);
    releaseFork.resolve();
    await flushing;
    assert.equal(
      owner.allowMissingRooms,
      true,
      "fork completion must not overwrite roomGeneration enabled while forked() waited",
    );
    await edit(owner, "unrelated note", "notes");
    await owner.flush();
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);
  const remix = (await loadAuthoredGame(remixId as never))!;
  assert.equal(remix.roomGeneration, true);
});

test("delayed catalog draft load preserves pre-existing catalog notes during fork transfer", async () => {
  const name = "compact-fork-delayed-drafts";
  const catalogId = testProjectId(name);
  const initial = await session(name, false, false, true);
  await initial.drafts().ready;
  initial.drafts().stage([{ key: "notes", content: "pre-existing catalog note" }]);
  await initial.drafts().flush();
  initial.dispose();

  const opened = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
  let remixId: string | undefined;
  const owner = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: `${name}-reopen`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
  });
  // Delay the catalog part-draft lock so owner.drafts().ready finishes AFTER fork triggers.
  const origLocksRequest = navigator.locks.request.bind(navigator.locks);
  const delayDraftReady = Promise.withResolvers<void>();
  const draftReadStarted = Promise.withResolvers<void>();
  let delayedOnce = false;
  navigator.locks.request = ((lockName: string, ...rest: unknown[]) => {
    if (!delayedOnce && lockName.startsWith(`monotio_agi.part-drafts/${catalogId}/`)) {
      delayedOnce = true;
      draftReadStarted.resolve();
      const callback = rest.at(-1) as (...args: unknown[]) => unknown;
      const wrapped = async (...args: unknown[]) => {
        await delayDraftReady.promise;
        return callback(...args);
      };
      return (origLocksRequest as (...args: unknown[]) => Promise<unknown>)(
        lockName,
        ...rest.slice(0, -1),
        wrapped,
      );
    }
    return (origLocksRequest as (...args: unknown[]) => Promise<unknown>)(lockName, ...rest);
  }) as typeof navigator.locks.request;
  try {
    const drafts = owner.drafts();
    await draftReadStarted.promise;
    drafts.stage([{ key: "logic:1", content: "return;" }]);
    await edit(owner, 'print("fork-while-loading"); return;');
    await owner.flush();
    assert.ok(remixId);
    delayDraftReady.resolve();
    await owner.drafts().flush();
  } finally {
    navigator.locks.request = origLocksRequest;
    owner.dispose();
  }

  const reopenedRemix = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
  const remixSession = openProjectSession({
    data: reopenedRemix.data,
    lifetime: reopenedRemix.lifetime!,
    admission: {
      runToken: `${name}-check-remix`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  const reopenedCatalog = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
  const catalogSession = openProjectSession({
    data: reopenedCatalog.data,
    lifetime: reopenedCatalog.lifetime!,
    admission: {
      runToken: `${name}-check-catalog`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  try {
    await remixSession.drafts().ready;
    await catalogSession.drafts().ready;
    assert.equal(
      remixSession
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "pre-existing catalog note",
      "delayed pre-existing catalog draft must be transferred to the remix, never deleted uncopied",
    );
    assert.equal(
      remixSession
        .drafts()
        .changes()
        .find((c) => c.key === "logic:1")?.content,
      "return;",
    );
    assert.deepEqual(catalogSession.drafts().changes(), []);
  } finally {
    remixSession.dispose();
    catalogSession.dispose();
  }
});

test("draft transfer refuses to overwrite another tab's existing remix draft", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-other-tab-draft";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  let remixLifetime: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData, lifetime) {
      remixId = forkedData.projectId;
      remixLifetime = lifetime;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await owner.drafts().ready;
    owner.drafts().stage([{ key: "notes", content: "catalog tab draft" }]);
    await owner.drafts().flush();
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    assert.ok(remixId && remixLifetime);

    // Another tab saves a note draft directly under the newly created remix before transfer runs.
    const otherTabDrafts = openProjectDrafts({
      place: initialPlace,
      read: savedNotes,
      projectId: remixId,
      lifetime: remixLifetime,
    });
    try {
      await otherTabDrafts.ready;
      otherTabDrafts.stage([{ key: "notes", content: "other tab remix draft" }]);
      await otherTabDrafts.flush();
    } finally {
      otherTabDrafts.dispose();
    }

    releaseFork.resolve();
    await flushing;
    await assert.rejects(owner.drafts().flush(), /another tab/);
    assert.match(owner.drafts().status().error, /another tab/);
  } finally {
    owner.dispose();
  }

  // Verify the other tab's remix draft was NOT overwritten and the catalog draft was NOT deleted.
  const verifyRemix = openProjectDrafts({
    place: initialPlace,
    read: savedNotes,
    projectId: remixId!,
    lifetime: remixLifetime!,
  });
  const catalogOpened = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
  const verifyCatalog = openProjectDrafts({
    place: initialPlace,
    read: savedNotes,
    projectId: catalogId,
    lifetime: catalogOpened.lifetime!,
  });
  try {
    await verifyRemix.ready;
    await verifyCatalog.ready;
    assert.deepEqual(verifyRemix.changes(), [{ key: "notes", content: "other tab remix draft" }]);
    assert.deepEqual(verifyCatalog.changes(), [{ key: "notes", content: "catalog tab draft" }]);
  } finally {
    verifyRemix.dispose();
    verifyCatalog.dispose();
  }
});

test("failed remix draft flush retains retirement until retry succeeds and preserves separate Undo steps", async () => {
  const name = "compact-fork-draft-retry-undo";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
  });
  const origSet = records.set.bind(records);
  let failRemixDraft = true;
  records.set = (key: IDBValidKey, value: unknown) => {
    if (
      failRemixDraft &&
      typeof key === "string" &&
      key.startsWith("part-drafts/remix-") &&
      key.endsWith("/notes")
    )
      throw new Error("Simulated remix draft write refusal");
    return origSet(key, value);
  };
  try {
    await owner.drafts().ready;
    // Two independently staged edits must stay two Undo steps after transfer.
    owner.drafts().stage([{ key: "notes", content: "step 1" }]);
    owner.drafts().endTyping();
    owner.drafts().stage([{ key: "notes", content: "step 2" }]);
    await owner.drafts().flush();
    await edit(owner, 'print("forked"); return;');
    await owner.flush();
    assert.ok(remixId);

    // First remix flush fails: catalog draft must stay intact.
    await assert.rejects(owner.drafts().flush(), /Simulated remix draft write refusal/);
    assert.equal(records.has(`part-drafts/${catalogId}/notes`), true);

    // Retry succeeds: remix draft persists AND catalog draft retires.
    failRemixDraft = false;
    await owner.drafts().flush();
    assert.equal(
      records.has(`part-drafts/${catalogId}/notes`),
      false,
      "pending catalog draft retirement must execute once retry flush succeeds",
    );
    assert.equal(records.has(`part-drafts/${remixId}/notes`), true);

    // Undo history preserves both separate edits.
    assert.equal(owner.drafts().undo(), true);
    assert.equal(
      owner
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "step 1",
    );
    assert.equal(owner.drafts().undo(), true);
    assert.equal(
      owner
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "UNEDITED_SENTINEL",
    );
  } finally {
    records.set = origSet;
    owner.dispose();
  }
});

test("catalog-fork handoff yields instead of displacing a live remix session", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-remix-collision";
  const catalogId = testProjectId(name);
  let remixId: string | undefined;
  let remixLifetime: string | undefined;
  let savedCalls = 0;
  const owner1 = await session(name, false, false, true, {
    async forked(forkedData, lifetime) {
      remixId = forkedData.projectId;
      remixLifetime = lifetime;
      forkEntered.resolve();
      await releaseFork.promise;
    },
    saved() {
      savedCalls++;
    },
  });
  let ownerRemix: ReturnType<typeof openProjectSession> | undefined;
  try {
    await edit(owner1, 'print("first"); return;');
    const flushing = owner1.flush();
    await forkEntered.promise;
    await edit(owner1, 'print("catalog-successor"); return;');
    assert.ok(remixId && remixLifetime);

    const remixOpened = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
    const remixInput = {
      data: remixOpened.data,
      lifetime: remixOpened.lifetime!,
      admission: {
        runToken: `${name}-live-remix`,
        admit: async () => ({
          status: "committed" as const,
          expected: null,
          current: null,
          patchGeneration: 1,
        }),
      },
    };
    ownerRemix = openProjectSession(remixInput);
    await edit(ownerRemix, 'print("live-remix-edit"); return;');

    releaseFork.resolve();
    await flushing.catch(() => {});

    // Borrowing the remix again must return the exact same live ownerRemix (no 3rd session).
    assert.equal(openProjectSession(remixInput), ownerRemix);
    assert.equal(ownerRemix.closed, false);
    assert.equal(savedCalls, 0);
    assert.equal(owner1.saveStatus().state, "conflict");
    // Both sessions' pending work stays preserved: ownerRemix saves cleanly, owner1 keeps recovery.
    await ownerRemix.flush();
    const recoveries = readProjectSaveRecoveries(storage, catalogId);
    assert.equal(recoveries.length, 1);
    assert.ok(recoveries[0]!.raw.includes("catalog-successor"));
    const savedRemix = (await loadAuthoredGame(remixId as never))!;
    assert.equal(
      (
        savedRemix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      'print("live-remix-edit"); return;',
    );
  } finally {
    ownerRemix?.dispose();
    owner1.dispose();
  }
});

test("failed removeItem in discard() still releases catalog lock, disposes session, preserves bytes, and throws", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-discard-fail";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  const origRemoveItem = storage.removeItem;
  const owner = await session(name, false, false, true, {
    async forked() {
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  let failRemove = false;
  storage.removeItem = (key: string) => {
    if (failRemove && key === oldKey) throw new Error("removeItem refused");
    origRemoveItem(key);
  };
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("discard-target"); return;');
    paint();
    const beforeDiscard = values.get(oldKey);
    assert.ok(beforeDiscard);

    failRemove = true;
    assert.throws(() => owner.discard(), /removeItem refused/);
    assert.equal(owner.closed, true, "session must dispose even when discard removeItem throws");
    assert.equal(values.get(oldKey), beforeDiscard, "journal bytes must be preserved on failure");

    releaseFork.resolve();
    await flushing.catch(() => {});

    let lockFree = false;
    await navigator.locks.request(oldKey, { ifAvailable: true }, (lock) => {
      lockFree = lock !== null;
    });
    assert.equal(lockFree, true, "catalog lock must not be stranded after failed discard()");
  } finally {
    storage.removeItem = origRemoveItem;
    owner.dispose();
  }
});

test("idempotent retry of a v1.2.6-shaped [a, b] journal keeping roomGeneration preserves its exact hash", async () => {
  const name = "compact-v126-retry-roomgen";
  const id = testProjectId(name);
  const setup = await session(name);
  const baseImage = setup.model.capture().lastAdmissibleBuild!.documentId;
  const baseBuildId = setup.model.capture().lastAdmissibleBuild!.identity.buildId;
  setup.dispose();
  const opened = (await loadAuthoredGameWithHistoryLifetime(id))!;
  const openedAt = 1_700_000_000_000;
  let imageA!: string;
  let imageB!: string;
  let reqA!: ProjectCommitRequest;
  let reqB!: ProjectCommitRequest;
  const opsA = [{ kind: "roomGeneration" as const, enabled: true }];
  const opsB = [
    { kind: "roomGeneration" as const, enabled: true },
    {
      kind: "edit" as const,
      metadata: { label: "Edit", origin: "logic" as const, author: "creator" as const, time: 2 },
      changes: [{ key: "logic:0", content: 'print("v126-keep-roomgen"); return;', version: 2 }],
    },
  ];

  // Build exact requests A (setRoomGeneration(true)) and B (edit logic:0 keeping roomGeneration:true).
  const builder = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    openedAt,
    admission: {
      runToken: `${name}-build`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
    write: async (req) => {
      if (!reqA) reqA = structuredClone(req);
      else reqB = structuredClone(req);
      return (await commitProject(req)).receipt;
    },
  });
  try {
    await builder.setRoomGeneration(true);
    imageA = builder.model.capture().lastAdmissibleBuild!.documentId;
    await builder.flush();
    await builder.submit({
      proposal: builder.model.propose(builder.model.capture(), "Edit", [
        { key: "logic:0", content: 'print("v126-keep-roomgen"); return;' },
      ]),
      label: "Edit",
      origin: "logic",
      author: "creator",
    });
    imageB = builder.model.capture().lastAdmissibleBuild!.documentId;
    await builder.flush();
  } finally {
    builder.dispose();
  }

  // Start a clean project at gen 1 and commit A and B with exact v1.2.6 journalHashes.
  const cleanName = `${name}-replay`;
  const cleanId = testProjectId(cleanName);
  const cleanSession = await session(cleanName);
  cleanSession.dispose();
  const cleanOpened = (await loadAuthoredGameWithHistoryLifetime(cleanId))!;
  const cleanExpected = {
    projectId: cleanId,
    lifetime: cleanOpened.lifetime!,
    generation: cleanOpened.data.generation!,
    revision: cleanOpened.data.library!.revision,
    authoring: authoringFingerprint(cleanOpened.data.authoringState, cleanOpened.data.workspace),
    buildId: baseBuildId,
  };
  const cleanReqA: ProjectCommitRequest = {
    ...structuredClone(reqA),
    projectId: cleanId,
    expected: cleanExpected,
    data: structuredClone(reqA.data),
  };
  const cleanReqB: ProjectCommitRequest = {
    ...structuredClone(reqB),
    projectId: cleanId,
    expected: cleanExpected,
    data: structuredClone(reqB.data),
  };
  // Capture v1.2.6-style [a, b] WITHOUT `predecessor` (v1.2.6 always diffed against base).
  const v126A = captureProjectJournal({
    request: cleanReqA,
    base: cleanOpened.data,
    expected: cleanExpected,
    openedAt,
    baseImage,
    image: imageA,
    operations: opsA,
  });
  const v126B = captureProjectJournal({
    request: cleanReqB,
    base: cleanOpened.data,
    expected: cleanExpected,
    openedAt,
    baseImage,
    image: imageB,
    operations: opsB,
  });
  // Commit A, then compute v1.2.6's rebased B (metadata UNTOUCHED) and commit B with that hash!
  const receiptA = (await commitProject(cleanReqA, v126A.hash)).receipt;
  const { hash: _ignoredHash, ...v126BBody } = v126B;
  const v126RebasedBBody = {
    ...v126BBody,
    base: receiptA.saved,
    baseImage: v126A.image,
    identity: { ...v126BBody.identity, expected: receiptA.saved },
    operations: v126BBody.operations.slice(v126A.operations.length),
  };
  const v126RebasedBHash = sha256Hex(
    new TextEncoder().encode(JSON.stringify(encodeJournalValue(v126RebasedBBody))),
  );
  await commitProject({ ...cleanReqB, expected: receiptA.saved }, v126RebasedBHash);

  // Now replay the v1.2.6 [a, b] journal on open (idempotent retry of both A and B).
  const key = projectSaveJournalKey(cleanId, "v126-retry");
  writeProjectSaveJournal(storage, key, [
    { capture: v126A, attempted: true },
    { capture: v126B, attempted: false },
  ]);
  const reloaded = (await loadAuthoredGame(cleanId))!;
  assert.equal(reloaded.generation, 3);
  assert.equal(reloaded.roomGeneration, true);
  assert.deepEqual(
    readProjectSaveRecoveries(storage, cleanId),
    [],
    "retrying a v1.2.6 [a, b] journal must not fail with a commit-ID hash mismatch",
  );
  assert.deepEqual(journals(), []);
});

test("recovering a v1.2.6-shaped [a, b] journal where predecessor adds a reference and successor omits references restores empty references", async () => {
  const name = "compact-v126-reverted-ref";
  const id = testProjectId(name);
  const setup = await session(name);
  // Seed base project with explicit empty references: [] so v1.2.6 difference(base, b) omits `references`.
  await setup.saveReferences(() => []);
  await setup.flush();
  setup.dispose();

  const opened = (await loadAuthoredGameWithHistoryLifetime(id))!;
  assert.deepEqual(opened.data.references, []);
  const openedAt = 1_700_000_000_000;
  const ref = roomReference(
    "ref-v126",
    1,
    "Ref A",
    { project: id, revision: opened.data.library!.revision },
    {
      width: 1,
      height: 1,
      rgba: Uint8Array.of(1, 2, 3, 255),
      bytes: Uint8Array.of(137, 80, 78, 71),
      mime: "image/png",
    },
  );
  let reqA!: ProjectCommitRequest;
  let reqB!: ProjectCommitRequest;
  let imageA!: string;
  let imageB!: string;
  let baseImage!: string;
  let baseExpected!: NonNullable<ProjectCommitRequest["expected"]>;
  const builder = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    openedAt,
    admission: {
      runToken: `${name}-build`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
    write: async (req) => {
      if (!reqA) {
        reqA = structuredClone(req);
        return {
          commitId: req.commitId,
          workspaceId: req.workspaceId,
          candidateHash: "1".repeat(64),
          documents: req.documents,
          saved: {
            projectId: id,
            generation: opened.data.generation! + 1,
            lifetime: opened.lifetime!,
            revision: req.data.library!.revision,
            authoring: authoringFingerprint(req.data.authoringState, req.data.workspace),
            buildId: req.buildId,
          },
        };
      }
      reqB = structuredClone(req);
      return {
        commitId: req.commitId,
        workspaceId: req.workspaceId,
        candidateHash: "2".repeat(64),
        documents: req.documents,
        saved: {
          projectId: id,
          generation: opened.data.generation! + 2,
          lifetime: opened.lifetime!,
          revision: req.data.library!.revision,
          authoring: authoringFingerprint(req.data.authoringState, req.data.workspace),
          buildId: req.buildId,
        },
      };
    },
  });
  try {
    baseImage = builder.model.capture().lastAdmissibleBuild!.documentId;
    baseExpected = {
      projectId: id,
      lifetime: opened.lifetime!,
      generation: opened.data.generation!,
      revision: opened.data.library!.revision,
      authoring: authoringFingerprint(opened.data.authoringState, opened.data.workspace),
      buildId: builder.model.capture().lastAdmissibleBuild!.identity.buildId,
    };
    await builder.saveReferences(() => [ref]);
    imageA = builder.model.capture().lastAdmissibleBuild!.documentId;
    await builder.flush();
    await builder.saveReferences(() => []);
    imageB = builder.model.capture().lastAdmissibleBuild!.documentId;
    await builder.flush();
  } finally {
    builder.dispose();
  }

  // Construct v1.2.6-shaped [a, b] WITHOUT `predecessor`: b omits `references` because it reverted to [].
  const v126A = captureProjectJournal({
    request: reqA,
    base: opened.data,
    expected: baseExpected,
    openedAt,
    baseImage,
    image: imageA,
    operations: [],
  });
  const v126B = captureProjectJournal({
    request: { ...reqB, expected: baseExpected },
    base: opened.data,
    expected: baseExpected,
    openedAt,
    baseImage,
    image: imageB,
    operations: [],
  });
  assert.ok("fields" in v126A.metadata && Object.hasOwn(v126A.metadata.fields, "references"));
  assert.ok("fields" in v126B.metadata && !Object.hasOwn(v126B.metadata.fields, "references"));

  const key = projectSaveJournalKey(id, "v126-reverted-ref");
  writeProjectSaveJournal(storage, key, [
    { capture: v126A, attempted: true },
    { capture: v126B, attempted: false },
  ]);
  const recovered = (await loadAuthoredGame(id))!;
  assert.equal(recovered.generation, opened.data.generation! + 2);
  assert.deepEqual(
    recovered.references ?? [],
    [],
    "recovering a v1.2.6 [a, b] journal must restore reverted empty references instead of keeping predecessor's reference",
  );
  assert.deepEqual(journals(), []);
  assert.deepEqual(readProjectSaveRecoveries(storage, id), []);
});

for (const order of ["catalog-then-remix", "remix-then-catalog"] as const)
  test(`quota failure on oldKey at handoff with crash before oldKey removal recovers edit 3 (${order})`, async () => {
    const forkEntered = Promise.withResolvers<void>();
    const releaseFork = Promise.withResolvers<void>();
    const name = `compact-fork-oldkey-quota-handoff-${order}`;
    const catalogId = testProjectId(name);
    const oldKey = projectSaveJournalKey(catalogId, name);
    const origSetItem = storage.setItem;
    let remixId: string | undefined;
    let crashedValues: Map<string, string> | undefined;
    const owner = await session(name, false, false, true, {
      async forked(forkedData) {
        remixId = forkedData.projectId;
        forkEntered.resolve();
        await releaseFork.promise;
      },
      saved() {
        owner.dispose();
      },
    });
    try {
      await edit(owner, 'print("edit-1"); return;');
      const flushing = owner.flush();
      await forkEntered.promise;
      await edit(owner, 'print("edit-2"); return;');
      paint();
      assert.ok(values.get(oldKey)?.includes("edit-2"));

      // oldKey keeps hitting quota for edit 3 (even during handoff), while remixKey succeeds!
      storage.setItem = (key: string, value: string) => {
        if (key === oldKey)
          throw new DOMException("Quota exceeded on oldKey", "QuotaExceededError");
        origSetItem(key, value);
        if (key.startsWith("monotio_agi.project-writes.remix-") && crashedValues === undefined)
          crashedValues = new Map(values);
      };
      await edit(owner, 'print("edit-3"); return;');
      paint();
      assert.ok(values.get(oldKey)?.includes("edit-2"));
      assert.equal(values.get(oldKey)?.includes("edit-3"), false);

      releaseFork.resolve();
      await flushing.catch(() => {});
    } finally {
      storage.setItem = origSetItem;
      owner.dispose();
    }
    assert.ok(remixId);
    const newKey = projectSaveJournalKey(remixId as never, name);
    assert.ok(
      crashedValues?.has(oldKey),
      "oldKey must still exist in the pre-removal crash snapshot",
    );
    assert.ok(crashedValues?.has(newKey), "remixKey must hold edit-3 in the crash snapshot");
    assert.ok(crashedValues?.get(oldKey)?.includes("edit-2"));
    assert.equal(crashedValues?.get(oldKey)?.includes("edit-3"), false);
    assert.ok(crashedValues?.get(newKey)?.includes("edit-3"));

    values.clear();
    for (const [k, v] of crashedValues!) values.set(k, v);

    let catalog!: CachedGameData;
    let remix!: CachedGameData;
    if (order === "catalog-then-remix") {
      catalog = (await loadAuthoredGame(catalogId))!;
      remix = (await loadAuthoredGame(remixId as never))!;
    } else {
      remix = (await loadAuthoredGame(remixId as never))!;
      catalog = (await loadAuthoredGame(catalogId))!;
    }
    assert.equal(remix.generation, 2);
    assert.equal(
      (
        remix.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
          text: string;
        }
      ).text,
      'print("edit-3"); return;',
    );
    assert.equal(catalog.generation, 1);
    assert.deepEqual(journals(), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, catalogId), []);
    assert.deepEqual(readProjectSaveRecoveries(storage, remixId as never), []);
  });

test("transient storage.getItem(oldKey) failure during remix open rejects instead of opening stale gen 1", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-remix-open-getitem-fail";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
  });
  try {
    await edit(owner, 'print("first"); return;');
    const flushing = owner.flush();
    await forkEntered.promise;
    await edit(owner, 'print("pending-in-catalog"); return;');
    owner.dispose();
    releaseFork.resolve();
    await flushing.catch(() => {});
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);
  assert.ok(values.has(oldKey));

  const origGetItem = storage.getItem;
  storage.getItem = (key: string) => {
    if (key === oldKey) throw new Error("Transient storage read failure");
    return origGetItem(key);
  };
  try {
    await assert.rejects(
      loadAuthoredGame(remixId as never),
      /Transient storage read failure/,
      "remix open must reject when a candidate source journal cannot be read transiently",
    );
    await assert.rejects(
      loadAuthoredGameWithHistoryLifetime(remixId as never),
      /Transient storage read failure/,
    );
  } finally {
    storage.getItem = origGetItem;
  }

  // Once storage reads recover, opening the remix recovers edit 2 cleanly with 0 conflicts.
  const recovered = (await loadAuthoredGame(remixId as never))!;
  assert.equal(recovered.generation, 2);
  assert.equal(
    (
      recovered.workspace!.documents.find((doc) => doc.key === "logic:0")!.content as {
        text: string;
      }
    ).text,
    'print("pending-in-catalog"); return;',
  );
  assert.deepEqual(journals(), []);
});

test("handoff collision with existing remix session and no pending successor retires oldKey without a false recovery marker", async () => {
  const forkEntered = Promise.withResolvers<void>();
  const releaseFork = Promise.withResolvers<void>();
  const name = "compact-fork-collision-no-successor";
  const catalogId = testProjectId(name);
  const oldKey = projectSaveJournalKey(catalogId, name);
  let remixId: string | undefined;
  let savedCalls = 0;
  const owner1 = await session(name, false, false, true, {
    async forked(forkedData) {
      remixId = forkedData.projectId;
      forkEntered.resolve();
      await releaseFork.promise;
    },
    saved() {
      savedCalls++;
    },
  });
  let ownerRemix: ReturnType<typeof openProjectSession> | undefined;
  try {
    await edit(owner1, 'print("first"); return;');
    const flushing = owner1.flush();
    await forkEntered.promise;
    assert.ok(remixId);

    const remixOpened = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
    const remixInput = {
      data: remixOpened.data,
      lifetime: remixOpened.lifetime!,
      admission: {
        runToken: `${name}-live-remix`,
        admit: async () => ({
          status: "committed" as const,
          expected: null,
          current: null,
          patchGeneration: 1,
        }),
      },
    };
    ownerRemix = openProjectSession(remixInput);
    await edit(ownerRemix, 'print("live-remix-edit"); return;');

    releaseFork.resolve();
    await flushing.catch(() => {});

    assert.equal(openProjectSession(remixInput), ownerRemix);
    assert.equal(savedCalls, 0);
    assert.equal(values.has(oldKey), false, "oldKey must retire cleanly when no successor remains");
    assert.deepEqual(journals(), []);
    assert.deepEqual(
      readProjectSaveRecoveries(storage, catalogId),
      [],
      "no false recovery marker may be left on catalog when nothing is unsaved",
    );
    assert.equal(owner1.pendingChanges, false, "owner1 must not report unsaved pendingChanges");
    assert.doesNotMatch(
      owner1.saveStatus().message,
      /unsaved|download/i,
      "yielded session with no unsaved edits must not claim unsaved edits to download",
    );
    await assert.rejects(edit(owner1, 'print("should-refuse"); return;'));
    await ownerRemix.flush();
  } finally {
    ownerRemix?.dispose();
    owner1.dispose();
  }
});

test("staging a remix draft inside saved() before transfer settles preserves the carried catalog draft in Undo history", async () => {
  const name = "compact-fork-draft-undo-early-stage";
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
    saved() {
      owner.drafts().stage([{ key: "notes", content: "new in remix" }]);
    },
  });
  try {
    await owner.drafts().ready;
    owner.drafts().stage([{ key: "notes", content: "carried from catalog" }]);
    await owner.drafts().flush();
    await edit(owner, 'print("forked"); return;');
    await owner.flush();
    assert.ok(remixId);
    await owner.drafts().flush();
    assert.equal(
      owner
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "new in remix",
    );
    assert.equal(owner.drafts().undo(), true);
    assert.equal(
      owner
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "carried from catalog",
      "first undo after early remix stage must revert to carried catalog draft, not UNEDITED_SENTINEL",
    );
    assert.equal(owner.drafts().undo(), true);
    assert.equal(
      owner
        .drafts()
        .changes()
        .find((c) => c.key === "notes")?.content,
      "UNEDITED_SENTINEL",
    );
  } finally {
    owner.dispose();
  }
});

// The rule: changing a built-in game makes a remix, and every unsaved edit moves along with it.
// An edit that no longer matches the game moves too: it waits beside the remix's part for the
// creator to choose, and the built-in game is left without it. Nothing locks.
const waitingNotes = [{ key: "notes", content: "typed over older notes" }];
/** A built-in game with a Notes edit that was typed over notes the game no longer has. */
async function catalogWithWaitingEdit(name: string) {
  const catalogId = testProjectId(name);
  const setup = await session(name, false, false, true);
  setup.dispose();
  const opened = (await loadAuthoredGameWithHistoryLifetime(catalogId))!;
  const earlier = openProjectDrafts({
    place: initialPlace,
    read: (key) => (key === "notes" ? "older notes" : undefined),
    projectId: catalogId,
    lifetime: opened.lifetime!,
    currentImage: () => "an-older-game",
  });
  await earlier.ready;
  earlier.stage(waitingNotes);
  await earlier.flush();
  earlier.dispose();
  return { catalogId, opened };
}
const admitted = (runToken: string) => ({
  runToken,
  admit: async () =>
    ({ status: "committed", expected: null, current: null, patchGeneration: 1 }) as const,
});
/** What a later visit finds waiting, in the remix first and then in the built-in game. */
async function waitingAfterReopen(catalogId: string, remixId: string) {
  const found: Record<string, readonly { key: string; content: unknown }[]> = {};
  for (const [name, projectId] of [
    ["remix", remixId],
    ["catalog", catalogId],
  ] as const) {
    const stored = (await loadAuthoredGameWithHistoryLifetime(projectId as never))!;
    const reopened = openProjectSession({
      data: stored.data,
      lifetime: stored.lifetime!,
      admission: admitted(`reopen-${name}-${remixId}`),
    });
    try {
      await reopened.drafts().ready;
      assert.equal(reopened.drafts().status().error, "", `${name} opens without a lock`);
      assert.equal(reopened.drafts().isBlocked(), false);
      assert.deepEqual(reopened.drafts().changes(), []);
      found[name] = reopened.drafts().waiting();
      await reopened.drafts().flush();
    } finally {
      reopened.dispose();
    }
  }
  return found;
}

test("a remix takes along an unsaved edit that no longer matches the game, and it waits there", async () => {
  const name = "compact-fork-waiting-edit";
  const { catalogId, opened } = await catalogWithWaitingEdit(name);
  let remixId: string | undefined;
  const owner = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: admitted(`${name}-fork`),
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
  });
  try {
    await owner.drafts().ready;
    assert.equal(owner.drafts().status().error, "");
    assert.equal(owner.drafts().isBlocked(), false);
    assert.deepEqual(owner.drafts().waiting(), waitingNotes);
    await edit(owner, 'print("fork-with-waiting-edit"); return;');
    await owner.flush();
    assert.ok(remixId);
    await owner.drafts().ready;
    assert.equal(owner.drafts().status().error, "");
    assert.deepEqual(owner.drafts().waiting(), waitingNotes, "the edit waits in the remix");
    assert.deepEqual(owner.drafts().changes(), []);
    await owner.drafts().flush();
  } finally {
    owner.dispose();
  }
  assert.equal(records.has(`part-drafts/${remixId}/notes`), true);
  assert.equal(
    records.has(`part-drafts/${catalogId}/notes`),
    false,
    "the built-in game no longer holds the edit",
  );
  assert.deepEqual(await waitingAfterReopen(catalogId, remixId!), {
    catalog: [],
    remix: waitingNotes,
  });
});

test("a waiting edit stays with the built-in game until the remix has saved it", async () => {
  const name = "compact-fork-waiting-edit-refused";
  const { catalogId, opened } = await catalogWithWaitingEdit(name);
  let remixId: string | undefined;
  const owner = openProjectSession({
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: admitted(`${name}-fork`),
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
  });
  const origSet = records.set.bind(records);
  let refuse = true;
  records.set = (key: IDBValidKey, value: unknown) => {
    if (
      refuse &&
      typeof key === "string" &&
      key.startsWith("part-drafts/remix-") &&
      key.endsWith("/notes")
    )
      throw new Error("Simulated remix draft write refusal");
    return origSet(key, value);
  };
  try {
    await owner.drafts().ready;
    await edit(owner, 'print("fork-with-refused-write"); return;');
    await owner.flush();
    assert.ok(remixId);
    await assert.rejects(owner.drafts().flush(), /Simulated remix draft write refusal/);
    assert.equal(records.has(`part-drafts/${catalogId}/notes`), true, "still in the built-in game");
    assert.deepEqual(owner.drafts().waiting(), waitingNotes, "and still on screen");
    refuse = false;
    await owner.drafts().flush();
    assert.equal(records.has(`part-drafts/${catalogId}/notes`), false);
    assert.equal(records.has(`part-drafts/${remixId}/notes`), true);
    assert.deepEqual(owner.drafts().waiting(), waitingNotes);
  } finally {
    records.set = origSet;
    owner.dispose();
  }
  assert.deepEqual(await waitingAfterReopen(catalogId, remixId!), {
    catalog: [],
    remix: waitingNotes,
  });
});

for (const refused of [false, true])
  test(`a waiting edit survives a tab closed right after the remix was made (${refused ? "its copy refused" : "its copy not yet saved"})`, async () => {
    const name = `compact-fork-waiting-edit-closed-${refused}`;
    const { catalogId, opened } = await catalogWithWaitingEdit(name);
    let remixId: string | undefined;
    const owner = openProjectSession({
      data: opened.data,
      lifetime: opened.lifetime!,
      admission: admitted(`${name}-fork`),
      forked(forkedData) {
        remixId = forkedData.projectId;
      },
      saved() {
        owner.dispose();
      },
    });
    const origSet = records.set.bind(records);
    if (refused)
      records.set = (key: IDBValidKey, value: unknown) => {
        if (
          typeof key === "string" &&
          key.startsWith("part-drafts/remix-") &&
          key.endsWith("/notes")
        )
          throw new Error("Simulated remix draft write refusal");
        return origSet(key, value);
      };
    try {
      await owner.drafts().ready;
      await edit(owner, 'print("fork-and-close"); return;');
      await owner.flush().catch(() => {});
    } finally {
      owner.dispose();
      records.set = origSet;
    }
    assert.ok(remixId);
    // The remix shows the edit when it is next opened. The built-in game may still hold its
    // own copy, as it does for every unsaved edit when the tab closes this early.
    const found = await waitingAfterReopen(catalogId, remixId);
    assert.deepEqual(found["remix"], waitingNotes);
    assert.ok(
      found["catalog"]!.every(({ content }) => content === waitingNotes[0]!.content),
      "the built-in game holds nothing but the same edit",
    );
  });

test("disposing the session inside saved() right after fork preserves the carried catalog draft on remix reopen", async () => {
  const name = "compact-fork-dispose-in-saved-draft";
  let remixId: string | undefined;
  const owner = await session(name, false, false, true, {
    forked(forkedData) {
      remixId = forkedData.projectId;
    },
    saved() {
      owner.dispose();
    },
  });
  try {
    await owner.drafts().ready;
    owner.drafts().stage([{ key: "notes", content: "carried across dispose" }]);
    await owner.drafts().flush();
    await edit(owner, 'print("fork-and-dispose"); return;');
    await owner.flush().catch(() => {});
  } finally {
    owner.dispose();
  }
  assert.ok(remixId);

  const reopenedRemix = (await loadAuthoredGameWithHistoryLifetime(remixId as never))!;
  const remixSession = openProjectSession({
    data: reopenedRemix.data,
    lifetime: reopenedRemix.lifetime!,
    admission: {
      runToken: `${name}-reopen-remix`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  try {
    await remixSession.drafts().ready;
    assert.deepEqual(
      remixSession.drafts().changes(),
      [{ key: "notes", content: "carried across dispose" }],
      "carried catalog draft must survive session disposal inside saved() on remix reopen",
    );
    await remixSession.drafts().flush();
  } finally {
    remixSession.dispose();
  }
});
