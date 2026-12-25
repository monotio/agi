import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import {
  buildProjectZip,
  readProjectContext,
  buildPublicGameZip,
} from "../src/archive/projectArchive.ts";
import { historyBootSemantic, historyFingerprint } from "../../src/agent/history.ts";
import { progressEntries } from "../src/saves/gameProgress.ts";
import { mapArchiveData } from "../src/world/roomMapStore.ts";
import { historyArchiveData } from "../src/archive/historyArchive.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import {
  readProjectHistory,
  writeProjectHistory,
} from "../../src/authoring/projectHistoryCodec.ts";
import { ProjectHistory } from "../../src/authoring/projectHistory.ts";
import { readStoredBody } from "../src/project/gameStorage.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { migrateAgentChats } from "../../src/agent/chats.ts";
import {
  traceImageChanges,
  makeCelsChanges,
  suggestImageCels,
} from "../../src/creative/imageOperations.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { replayHistorySegment } from "./worker-ctx.ts";
import { testProjectId } from "./identity.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import {
  decodeJournalValue,
  encodeJournalValue,
  type ProjectJournalCapture,
} from "../src/project/projectJournalCapture.ts";
import {
  authoringFingerprint,
  commitProject,
  loadAuthoredGame,
  loadAuthoredGameWithHistoryLifetime,
} from "../src/project/gameStorage.ts";
import { restoreProjectEdits } from "../src/project/projectEditsRestore.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { requireProjectId, type ProjectId } from "../../src/gameIdentity.ts";

/**
 * The first released archive formats, as the 1.0 app wrote them: a Game and
 * a Project download of the bundled tutorial after a short play session
 * (a walk, a command, an autosave). They are never regenerated. Every later
 * version must keep reading them; a format change that cannot is a new
 * version with a migration, and these bytes stay as its input.
 */
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`./formats/${name}`, import.meta.url)));

/** A released ZIP member's text, walking the local headers (those writers stored every file). */
function member(zip: Uint8Array, name: string): string {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = 0; view.getUint32(at, true) === 0x04034b50;) {
    assert.equal(view.getUint16(at + 8, true), 0, "stored, not compressed");
    const size = view.getUint32(at + 18, true);
    const nameLength = view.getUint16(at + 26, true);
    const start = at + 30 + nameLength + view.getUint16(at + 28, true);
    if (new TextDecoder().decode(zip.subarray(at + 30, at + 30 + nameLength)) === name)
      return new TextDecoder().decode(zip.subarray(start, start + size));
    at = start + size;
  }
  assert.fail(`${name} is not in the archive`);
}

test("a 1.0 Game download preserves every released field while re-export adds optional conventions", async () => {
  const zip = fixture("game-v1.zip");
  const game = await readGameZip(zip);
  assert.equal(game.title, "Adventure Department");
  assert.deepEqual(game.metadata, {
    description: "Learn pictures, sprites and priority in a three-room tutorial.",
    author: "Monotio",
    license: "MIT",
  });
  assert.equal(game.roomGeneration, false);
  assert.equal(game.project, undefined);
  assert.deepEqual(Object.keys(game.files).sort(), [
    "LOGDIR",
    "OBJECT",
    "PICDIR",
    "SNDDIR",
    "VIEWDIR",
    "VOL.0",
    "WORDS.TOK",
  ]);
  // New exports add conventions while retaining every released field.
  const again = buildPublicGameZip({
    files: game.files,
    title: game.title!,
    roomGeneration: false,
    library: {
      ...game.metadata,
      version: 1,
      revision: "0".repeat(64) as never,
      source: "zip",
      validation: { status: "unverified", message: "" },
    },
  });
  const { authoringConventions, ...metadata } = JSON.parse(member(again, "GAME.JSON"));
  assert.deepEqual(authoringConventions, { version: 0 });
  assert.deepEqual(metadata, JSON.parse(member(zip, "GAME.JSON")));
});

test("the released 1.1.0 tutorial's Game download reads back as the game it was", async () => {
  // Written by the v1.1.0 Game download writer from the v1.1.0 tutorial
  // sources; never regenerated. Its revision is the 1.1.0 catalog release's.
  const zip = fixture("tutorial-1.1.zip");
  const game = await readGameZip(zip);
  assert.equal(game.title, "Adventure Department");
  assert.deepEqual(game.metadata, {
    description: "Learn pictures, sprites and priority in a three-room tutorial.",
    author: "Monotio",
    license: "MIT",
  });
  assert.equal(game.roomGeneration, false);
  assert.equal(game.project, undefined);
  assert.equal(
    await gameRevision(game.files),
    "dff9b56afa2c48180b8698dead64d2245333a3b3d829dddd931b3d38c60e7c9a",
  );
});

test("a 1.0 Project download restores its session, map, progress and tests", async () => {
  const zip = fixture("project-v1.zip");
  const project = await readGameZip(zip);
  assert.equal(project.title, "Adventure Department");
  assert.equal(project.project?.provider, "stub");
  assert.equal(project.project?.model, "offline-tutorial");
  assert.deepEqual(project.project?.transcript, []);
  assert.equal((project.project?.authoringState?.["authoring"] as { version?: number }).version, 1);
  assert.ok(project.files["TESTS.JSON"], "stored game tests travel with the project");
  assert.equal(project.backupWarning, undefined);
  assert.equal(project.mapWarning, undefined);
  const autosave = project.progress?.autosave;
  assert.equal(autosave?.format, "monotio.agi.autosave");
  assert.equal(autosave?.version, 1);
  assert.ok(autosave && autosave.room >= 1);
  assert.equal(project.history?.recording.version, 1);
  assert.equal(project.history?.recording.profile, "2.936");
  assert.ok(project.history && project.history.recording.segments.length >= 1);
  assert.ok(project.map, "the world map is readable");

  for (const segment of project.history!.recording.segments) {
    assert.deepEqual(
      historyFingerprint(historyBootSemantic(segment.boot)),
      segment.boot.fingerprint,
    );
    assert.deepEqual(
      historyFingerprint(historyBootSemantic({ ...segment.boot, amigaRegion: "ntsc" })),
      segment.boot.fingerprint,
    );
  }

  // Re-exporting what was read writes the same sidecar bytes.
  assert.equal(mapArchiveData(project.map!), member(zip, "MAP.JSON"));
  assert.equal(historyArchiveData(project.history!), member(zip, "HISTORY.JSON"));
  const [autosaveEntry] = progressEntries(project.progress!);
  assert.equal(autosaveEntry?.data, member(zip, "SAVES/AUTOSAVE.JSON"));
});

test("the executed version-1 history in the released Project replays from its original bytes", async () => {
  const original = fixture("project-v1.zip");
  const before = original.slice();
  const project = await readGameZip(original);
  assert.equal(project.history?.recording.version, 1);
  let actions = 0;
  for (const segment of project.history!.recording.segments) {
    actions += segment.events.length;
    const drive = replayHistorySegment(segment);
    assert.equal(drive.error, null);
    assert.equal(drive.diverged, null);
    assert.equal(drive.applied, segment.events.length);
  }
  assert.ok(actions > 0);
  assert.deepEqual(original, before);
});

test("removed intermediate project formats refuse without changing their input", () => {
  const project = JSON.parse(member(fixture("project-v1.zip"), "PROJECT.JSON"));
  for (const version of [2, 3, 4]) {
    const offered = { ...project, version };
    const bytes = new TextEncoder().encode(JSON.stringify(offered));
    const before = bytes.slice();
    assert.throws(() => readProjectContext(bytes, new Map(), ""), /version is not supported/);
    assert.deepEqual(bytes, before);
    const body = { format: "monotio.agi.stored-project", version };
    assert.throws(() => readStoredBody(body, testProjectId("unknown")), /version is not supported/);
    assert.deepEqual(body, { format: "monotio.agi.stored-project", version });
  }
  const workspace = { ...writeProjectWorkspace({ notes: "Friendly tone." }), version: 2 };
  const before = structuredClone(workspace);
  assert.throws(() => readProjectWorkspace(workspace), /Unsupported project workspace version/);
  assert.deepEqual(workspace, before);
  const history = {
    ...writeProjectHistory(new ProjectHistory(sha256Hex).capture(), sha256Hex),
    version: 2,
  };
  assert.throws(
    () => readProjectHistory(history, sha256Hex),
    /Unsupported project history version/,
  );
});

test("version 1 optional chats, notes, images, native art and History round trip together", async () => {
  const original = await readGameZip(fixture("game-v1.zip"));
  const rgba = Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255);
  const image = {
    title: "Two frames",
    mime: "image/png",
    encoded: encodePngRgba(2, 1, rgba),
    width: 2,
    height: 1,
    rgba,
  };
  const documents: Record<string, ProjectContent> = {
    notes: "Friendly tone.",
    "picture:1": Uint8Array.of(255),
  };
  for (const change of traceImageChanges(documents, "picture:1", image, 0.5))
    documents[change.key] = change.content!;
  for (const change of makeCelsChanges(
    documents,
    "view:255",
    image,
    suggestImageCels(image, 2),
    PROFILES["2.936"]!,
  ))
    documents[change.key] = change.content!;
  const history = new ProjectHistory(sha256Hex);
  history.record(documents, {
    label: "Image task",
    origin: "agent",
    author: "agent",
    time: 1,
    chatId: "task",
    messageId: "reply",
  });
  const workspace = writeProjectWorkspace(documents);
  const projectHistory = writeProjectHistory(history.capture(), sha256Hex);
  const chats = migrateAgentChats({});
  const data = {
    projectId: testProjectId("optional-data"),
    title: "Optional data",
    authoredAt: "",
    files: original.files,
    words: original.words,
    workspace,
    projectHistory,
    chats,
  };
  const zip = await buildProjectZip(data);
  const envelope = JSON.parse(
    new TextDecoder().decode((await readZipEntries(zip)).get("PROJECT.JSON")),
  );
  assert.equal(envelope.version, 1);
  assert.equal(envelope.workspace.version, 1);
  assert.equal(envelope.projectHistory.version, 1);
  const opened = await readGameZip(zip);
  assert.deepEqual(opened.project?.workspace, workspace);
  assert.deepEqual(opened.project?.projectHistory, projectHistory);
  assert.deepEqual(opened.project?.chats, chats);
  assert.equal(opened.project?.provider, undefined);
  assert.deepEqual(readProjectWorkspace(opened.project!.workspace), documents);
  assert.equal(
    readProjectHistory(opened.project!.projectHistory, sha256Hex).commits[0]?.messageId,
    "reply",
  );
});

interface CompactJournalFixture {
  readonly release: string;
  readonly projectId: ProjectId;
  readonly lifetime: string;
  readonly base: unknown;
  readonly journalKey: string;
  readonly journal: string;
  readonly expected: {
    readonly baseBuildId: string;
    readonly buildId: string;
    readonly revision: string;
    readonly documentId: string;
    readonly logic0: string;
    readonly logic1: string;
    readonly bindings: Record<string, { readonly kind: string; readonly num: number }>;
  };
}

function loadCompactJournalV126(): CompactJournalFixture {
  return JSON.parse(
    new TextDecoder().decode(fixture("compact-journal-v1.2.6.json")),
  ) as CompactJournalFixture;
}

// Shared in-memory browser storage for compact-journal recovery tests because
// gameStorage caches its opened IDBDatabase connection across tests.
let sharedRecords: Map<IDBValidKey, unknown> | undefined;
const sharedStorageValues = new Map<string, string>();
const sharedStorage = {
  get length() {
    return sharedStorageValues.size;
  },
  key: (index: number) => [...sharedStorageValues.keys()][index] ?? null,
  getItem: (key: string) => sharedStorageValues.get(key) ?? null,
  setItem: (key: string, value: string) => {
    sharedStorageValues.set(key, value);
  },
  removeItem: (key: string) => {
    sharedStorageValues.delete(key);
  },
} as Storage;

function installCompactJournalEnvironment() {
  if (sharedRecords === undefined) {
    sharedRecords = installIndexedDbFixture();
    installWebLocksFixture();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: sharedStorage });
  }
  sharedRecords.clear();
  sharedStorageValues.clear();
  return { records: sharedRecords, values: sharedStorageValues, storage: sharedStorage };
}

function seedV126Base(records: Map<IDBValidKey, unknown>, sample: CompactJournalFixture) {
  const baseData = decodeJournalValue(sample.base) as CachedGameData;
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
  return baseData;
}

function tamperJournal(
  raw: string,
  mutate: (capture: ProjectJournalCapture) => ProjectJournalCapture,
  rehash: boolean,
): string {
  const envelope = JSON.parse(raw) as { version: number; entries: unknown };
  const entries = decodeJournalValue(envelope.entries) as {
    attempted: boolean;
    capture: ProjectJournalCapture;
  }[];
  let next = mutate(structuredClone(entries[0]!.capture));
  if (rehash) {
    const { hash: _oldHash, ...intent } = next;
    next = {
      ...next,
      hash: sha256Hex(new TextEncoder().encode(JSON.stringify(encodeJournalValue(intent)))),
    };
  }
  entries[0]!.capture = next;
  return JSON.stringify({ version: envelope.version, entries: encodeJournalValue(entries) });
}

test("a real v1.2.6 compact journal with named bindings recovers cleanly across loadAuthoredGame and restoreProjectEdits", async (t) => {
  const sample = loadCompactJournalV126();
  assert.equal(sample.release, "1.2.6");
  const { records, values } = installCompactJournalEnvironment();

  // 1. Automatic pending-journal recovery on loadAuthoredGame.
  seedV126Base(records, sample);
  values.set(sample.journalKey, sample.journal);

  const recovered = (await loadAuthoredGame(sample.projectId))!;
  assert.ok(recovered);
  assert.equal(recovered.generation, 2);
  assert.equal(recovered.library?.revision, sample.expected.revision);
  assert.equal(values.has(sample.journalKey), false, "recovered journal is cleared");

  const recoveredDocs = readProjectWorkspace(recovered.workspace!);
  assert.equal(recoveredDocs["logic:0"], sample.expected.logic0);
  assert.equal(recoveredDocs["logic:1"], sample.expected.logic1);
  assert.deepEqual(JSON.parse(recoveredDocs["bindings"] as string), sample.expected.bindings);

  // The stored commit receipt preserves the exact v1.2.6 buildId, commitId, and journalHash.
  const envelope = JSON.parse(sample.journal) as { entries: unknown };
  const originalCapture = (
    decodeJournalValue(envelope.entries) as { capture: ProjectJournalCapture }[]
  )[0]!.capture;
  const receiptRecord = records.get(
    `commit/${sample.projectId}/${originalCapture.identity.commitId}`,
  ) as { receipt: { journalHash?: string; saved: { buildId: string; lifetime: string } } };
  assert.ok(receiptRecord);
  assert.equal(receiptRecord.receipt.journalHash, originalCapture.hash);
  assert.equal(receiptRecord.receipt.saved.buildId, sample.expected.buildId);
  assert.equal(receiptRecord.receipt.saved.lifetime, sample.lifetime);

  // Reopening the recovered project in v1.3.0 preserves untouched v1.2.6 logic:1 bytes
  // across an unrelated PICTURE edit, save, and Undo.
  const loaded = (await loadAuthoredGameWithHistoryLifetime(sample.projectId))!;
  const beforeLogic1 = openContainer(new Map(Object.entries(loaded.data.files))).getResource(
    "logic",
    1,
  )!;
  const session = openProjectSession({
    data: loaded.data,
    lifetime: loaded.lifetime!,
    admission: {
      runToken: "after-v126-recovery",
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
  assert.deepEqual(session.capture().diagnostics, []);
  const picEdit = await session.submit({
    proposal: session.model.propose(session.model.capture(), "Draw picture", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
    label: "Draw picture",
    origin: "picture",
    author: "creator",
  });
  assert.equal(picEdit.status, "committed");
  await session.flush();
  const undoEdit = await session.undo();
  assert.equal(undoEdit?.status, "committed");
  await session.flush();
  session.dispose();
  const afterUndo = (await loadAuthoredGame(sample.projectId))!;
  assert.deepEqual(
    [...openContainer(new Map(Object.entries(afterUndo.files))).getResource("logic", 1)!],
    [...beforeLogic1],
  );

  // 2. Pending-edits download restore (restoreProjectEdits) against a fresh v1.2.6 base.
  records.clear();
  values.clear();
  seedV126Base(records, sample);
  const restoredId = await restoreProjectEdits(
    new Map([["RECOVERY-DATA/JOURNAL-1.JSON", new TextEncoder().encode(sample.journal)]]),
  );
  assert.equal(restoredId, sample.projectId);
  const restored = (await loadAuthoredGame(sample.projectId))!;
  assert.equal(restored.generation, 2);
  assert.equal(restored.library?.revision, sample.expected.revision);
  const restoredDocs = readProjectWorkspace(restored.workspace!);
  assert.equal(restoredDocs["logic:0"], sample.expected.logic0);
  assert.equal(restoredDocs["logic:1"], sample.expected.logic1);
  assert.deepEqual(JSON.parse(restoredDocs["bindings"] as string), sample.expected.bindings);
});

test("tampering with a v1.2.6 compact journal image, hash, or buildId is rejected without modifying the stored project", async () => {
  const sample = loadCompactJournalV126();
  const { records, values } = installCompactJournalEnvironment();
  const badHex = "f".repeat(64);

  const tamperedCases: readonly {
    readonly name: string;
    readonly journal: string;
    readonly pattern: RegExp;
  }[] = [
    {
      name: "hash mismatch",
      journal: tamperJournal(
        sample.journal,
        (c) => ({ ...c, identity: { ...c.identity, buildId: badHex } }),
        false,
      ),
      pattern: /unreadable data/,
    },
    {
      name: "mismatched final buildId",
      journal: tamperJournal(
        sample.journal,
        (c) => ({ ...c, identity: { ...c.identity, buildId: badHex } }),
        true,
      ),
      pattern: /could not be rebuilt/,
    },
    {
      name: "mismatched final document image",
      journal: tamperJournal(sample.journal, (c) => ({ ...c, image: badHex }), true),
      pattern: /could not be rebuilt/,
    },
    {
      name: "mismatched base document image",
      journal: tamperJournal(sample.journal, (c) => ({ ...c, baseImage: badHex }), true),
      pattern: /could not be rebuilt/,
    },
    {
      name: "mismatched base buildId",
      journal: tamperJournal(
        sample.journal,
        (c) => ({
          ...c,
          base: { ...c.base, buildId: badHex },
          identity: {
            ...c.identity,
            expected: c.identity.expected ? { ...c.identity.expected, buildId: badHex } : null,
          },
        }),
        true,
      ),
      pattern: /could not be rebuilt/,
    },
  ];

  for (const testCase of tamperedCases) {
    records.clear();
    values.clear();
    const baseData = seedV126Base(records, sample);
    await assert.rejects(
      restoreProjectEdits(
        new Map([["RECOVERY-DATA/JOURNAL-1.JSON", new TextEncoder().encode(testCase.journal)]]),
      ),
      testCase.pattern,
      testCase.name,
    );
    const untouched = (await loadAuthoredGame(sample.projectId))!;
    assert.equal(untouched.generation, 1, testCase.name);
    assert.equal(untouched.library?.revision, baseData.library?.revision, testCase.name);
  }

  // Conflict check stays intact when the stored project advanced past the v1.2.6 base.
  records.clear();
  values.clear();
  const baseData = seedV126Base(records, sample);
  await commitProject({
    projectId: sample.projectId,
    workspaceId: "other-window",
    commitId: "other-window",
    expected: {
      projectId: sample.projectId,
      generation: baseData.generation!,
      lifetime: sample.lifetime,
      revision: baseData.library!.revision,
      authoring: authoringFingerprint(baseData.authoringState, baseData.workspace),
      buildId: sample.expected.baseBuildId,
    },
    buildId: sample.expected.baseBuildId,
    documents: [],
    data: { ...baseData, title: "Changed in another window" },
  });
  await assert.rejects(
    restoreProjectEdits(
      new Map([["RECOVERY-DATA/JOURNAL-1.JSON", new TextEncoder().encode(sample.journal)]]),
    ),
    /changed after these edits were made/,
  );
  const current = (await loadAuthoredGame(sample.projectId))!;
  assert.equal(current.title, "Changed in another window");
  assert.equal(current.generation, 2);
});

test("legacy v1.2.6 journal replay keeps typed language rejection of a follow-up flag assignment", async (t) => {
  // Captured directly from the tagged v1.2.6 writer: valid edit 1 followed by
  // `game_won = 1; return;` (rejected by typed language diagnostics in v1.2.6,
  // leaving edit 1 as the runnable image and edit 2 as a draft).
  const projectId = requireProjectId("local-v126-rejected-draft");
  const lifetime = "00000000-0000-4000-8000-000000000001";
  const baseDocs = {
    bindings: JSON.stringify({ game_won: { kind: "flag", num: 50 } }),
    "logic:0": "set(game_won); return;",
    "picture:1": Uint8Array.of(255),
  };
  const baseCompiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: baseDocs,
    bindingExpansion: "untyped",
  });
  const expectedRevision = "6c96169d6e13c8725e4c336b9a99be6a44bfce1cbd640f42f448ce34c449c6b7";
  const expectedBuildId = "e638a0def2cde38ab1655a177fc51446126e1cb6a7d093db48f4c7e22580efa5";
  const journalKey = "monotio_agi.project-writes.local-v126-rejected-draft.v126draft";
  const journal =
    '{"version":2,"entries":["array",[["record",[["attempted",false],["capture",["record",[["base",["record",[["authoring","2e0323f0c5be38289de56ead27f7c3ea916e0d7b52dd5915d354ad3802ec27dc"],["buildId","dc233debd25f5f4123f7aeacaa467694a77ad6722c4994bd72883d35cb005f91"],["generation",1],["lifetime","00000000-0000-4000-8000-000000000001"],["projectId","local-v126-rejected-draft"],["revision","b2cae4ab4d3ce072ef638984a929da625372b00ea4519d4fa7007c782c526c50"]]]],["baseImage","5fed528554d1a1b486c744f4c2f1f6e302f8c0e2b14de5c78790a0d7698d1f7f"],["hash","a1f5dd44724d4dcb7ce3bf05057f48fce9ba7cb354a8fb2cd6385b32f90191b2"],["identity",["record",[["buildId","e638a0def2cde38ab1655a177fc51446126e1cb6a7d093db48f4c7e22580efa5"],["commitId","edit-v126draft-1"],["expected",["record",[["authoring","2e0323f0c5be38289de56ead27f7c3ea916e0d7b52dd5915d354ad3802ec27dc"],["buildId","dc233debd25f5f4123f7aeacaa467694a77ad6722c4994bd72883d35cb005f91"],["generation",1],["lifetime","00000000-0000-4000-8000-000000000001"],["projectId","local-v126-rejected-draft"],["revision","b2cae4ab4d3ce072ef638984a929da625372b00ea4519d4fa7007c782c526c50"]]]],["projectId","local-v126-rejected-draft"],["workspaceId","session-00000000-0000-4000-8000-000000000001"]]]],["image","b46f574a742a51ede02b0a8dacf76b4fdcfd0e01714c6ec4d2e2018a87bbf1f5"],["metadata",["record",[["fields",["record",[["authoredAt",["record",[["value","2023-11-14T22:13:20.000Z"]]]],["chats",["record",[["value",["record",[["active",null],["chats",["array",[]]],["format","monotio.agi.chats"],["version",1]]]]]]],["generation",["record",[["value",1]]]],["library",["record",[["fields",["record",[["revision",["record",[["value","6c96169d6e13c8725e4c336b9a99be6a44bfce1cbd640f42f448ce34c449c6b7"]]]],["validation",["record",[["fields",["record",[["message",["record",[["value","Resources changed. Check the opening again to refresh its preview."]]]]]]],["keys",["array",["message","status"]]]]]]]]],["keys",["array",["revision","source","validation","version"]]]]]],["projectId",["record",[["value","local-v126-rejected-draft"]]]]]]],["keys",["array",["authoredAt","authoringConventions","chats","generation","library","projectId","title"]]]]]],["openedAt",1700000000000],["operations",["array",[["record",[["changes",["array",[["record",[["content","set(game_won); print(\\"ok\\"); return;"],["key","logic:0"],["version",2]]]]]],["kind","edit"],["metadata",["record",[["author","creator"],["label","Valid edit"],["origin","logic"],["time",1700000000000]]]]]],["record",[["changes",["array",[["record",[["content","game_won = 1; return;"],["key","logic:0"],["version",3]]]]]],["kind","edit"],["metadata",["record",[["author","creator"],["label","Rejected flag assign"],["origin","logic"],["time",1700000000000]]]]]]]]],["versions",["array",[["record",[["key","logic:0"],["version",3]]]]]]]]]]]]]}';

  const seed = (records: Map<IDBValidKey, unknown>) => {
    records.set(projectId, {
      projectId,
      title: "v1.2.6 Rejected Draft",
      authoredAt: "2023-11-14T22:13:20.000Z",
      generation: 1,
      files: Object.fromEntries(baseCompiled.files()),
      words: [],
      workspace: writeProjectWorkspace(baseDocs),
      authoringConventions: { version: 1 },
      library: {
        version: 1,
        revision: baseCompiled.build.identity.revision,
        source: "authored",
        validation: { status: "unverified", message: "Ready to check." },
      },
      format: "monotio.agi.stored-project",
      version: 1,
    });
    records.set(`lifetime/${projectId}`, {
      projectId: `lifetime/${projectId}`,
      epoch: lifetime,
      deleted: false,
    });
  };

  // 1. Pending-edits restore succeeds and keeps edit 2 as draft while retaining edit 1 bytes.
  const { records, values } = installCompactJournalEnvironment();
  seed(records);
  const restoredId = await restoreProjectEdits(
    new Map([["RECOVERY-DATA/JOURNAL-1.JSON", new TextEncoder().encode(journal)]]),
  );
  assert.equal(restoredId, projectId);
  const restored = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  assert.equal(restored.data.generation, 2);
  assert.equal(restored.data.library?.revision, expectedRevision);
  assert.equal(readProjectWorkspace(restored.data.workspace!)["logic:0"], "game_won = 1; return;");
  const receipt = records.get(`commit/${projectId}/edit-v126draft-1`) as {
    receipt: { saved: { buildId: string } };
  };
  assert.equal(receipt.receipt.saved.buildId, expectedBuildId);

  const reopened = openProjectSession({
    data: restored.data,
    lifetime: restored.lifetime!,
    admission: {
      runToken: "reopen-v126-draft",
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
  );
  assert.equal(
    reopened.model.capture().lastAdmissibleBuild!.documents()["logic:0"],
    'set(game_won); print("ok"); return;',
  );
  reopened.dispose();

  // 2. Automatic recovery from localStorage recovers identically.
  records.clear();
  values.clear();
  seed(records);
  values.set(journalKey, journal);
  const recovered = (await loadAuthoredGame(projectId))!;
  assert.equal(recovered.generation, 2);
  assert.equal(recovered.library?.revision, expectedRevision);
  assert.equal(values.has(journalKey), false);
});

test("recovery rejects tampered or missing base buildId in both typed and untyped modes", async (t) => {
  const { records, values } = installCompactJournalEnvironment();
  const badHex = "f".repeat(64);

  // 1. Typed PICTURE-only journal with tampered base.buildId + identity.expected.buildId.
  const typedId = testProjectId("typed-tampered-base-build");
  const typedDocs = {
    "logic:0": "return;",
    "picture:1": Uint8Array.of(255),
  };
  const typedCompiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    profileId: "2.936",
    documents: typedDocs,
  });
  await commitProject({
    projectId: typedId,
    workspaceId: "seed",
    commitId: "seed",
    expected: null,
    buildId: typedCompiled.build.identity.buildId,
    documents: [],
    data: {
      title: "Typed Picture Base",
      files: Object.fromEntries(typedCompiled.files()),
      words: [],
      workspace: writeProjectWorkspace(typedDocs),
      authoringConventions: { version: 1 },
    },
  });
  const savedTyped = (await loadAuthoredGameWithHistoryLifetime(typedId))!;
  const savedBodySnapshot = structuredClone(records.get(typedId));
  const savedLifetimeSnapshot = structuredClone(records.get(`lifetime/${typedId}`));
  const frames = new Map<number, FrameRequestCallback>();
  let frameSeq = 0;
  const rafDesc = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const cafDesc = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: FrameRequestCallback) => {
      frames.set(++frameSeq, cb);
      return frameSeq;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => frames.delete(id),
  });
  t.after(() => {
    if (rafDesc) Object.defineProperty(globalThis, "requestAnimationFrame", rafDesc);
    else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
    if (cafDesc) Object.defineProperty(globalThis, "cancelAnimationFrame", cafDesc);
    else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
  });

  const session = openProjectSession({
    data: savedTyped.data,
    lifetime: savedTyped.lifetime!,
    admission: {
      runToken: "typedpic",
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  await session.ready;
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Draw picture", [
      { key: "picture:1", content: Uint8Array.of(240, 3, 255) },
    ]),
    label: "Draw picture",
    origin: "picture",
    author: "creator",
  });
  for (const cb of [...frames.values()]) cb(0);
  frames.clear();
  const [typedKey, typedRaw] = [...values.entries()].find(([k]) =>
    k.startsWith(`monotio_agi.project-writes.${typedId}.`),
  )!;
  session.dispose();

  const tamperedTypedRaw = tamperJournal(
    typedRaw,
    (c) => ({
      ...c,
      base: { ...c.base, buildId: badHex },
      identity: {
        ...c.identity,
        expected: c.identity.expected ? { ...c.identity.expected, buildId: badHex } : null,
      },
    }),
    true,
  );

  // Typed restoreProjectEdits must refuse the tampered base buildId.
  records.clear();
  values.clear();
  records.set(typedId, structuredClone(savedBodySnapshot));
  records.set(`lifetime/${typedId}`, structuredClone(savedLifetimeSnapshot));
  await assert.rejects(
    restoreProjectEdits(
      new Map([["RECOVERY-DATA/JOURNAL-1.JSON", new TextEncoder().encode(tamperedTypedRaw)]]),
    ),
    /could not be rebuilt/,
  );
  assert.equal((await loadAuthoredGame(typedId))!.generation, 1);

  // Typed automatic recovery must also refuse the tampered base buildId.
  records.clear();
  values.clear();
  records.set(typedId, structuredClone(savedBodySnapshot));
  records.set(`lifetime/${typedId}`, structuredClone(savedLifetimeSnapshot));
  values.set(typedKey, tamperedTypedRaw);
  assert.equal((await loadAuthoredGame(typedId))!.generation, 1);

  // 2. Checked-in v1.2.6 fixture with both base.buildId and identity.expected.buildId omitted.
  const sample = loadCompactJournalV126();
  const omittedBaseBuildIdRaw = tamperJournal(
    sample.journal,
    (c) => {
      const nextBase = { ...c.base } as Record<string, unknown>;
      delete nextBase["buildId"];
      const nextExpected = c.identity.expected
        ? ({ ...c.identity.expected } as Record<string, unknown>)
        : null;
      if (nextExpected) delete nextExpected["buildId"];
      return {
        ...c,
        base: nextBase as unknown as ProjectJournalCapture["base"],
        identity: {
          ...c.identity,
          expected: nextExpected as unknown as ProjectJournalCapture["identity"]["expected"],
        },
      };
    },
    true,
  );
  records.clear();
  values.clear();
  seedV126Base(records, sample);
  values.set(sample.journalKey, omittedBaseBuildIdRaw);
  assert.equal(
    (await loadAuthoredGame(sample.projectId))!.generation,
    1,
    "automatic recovery must refuse a journal with omitted base buildId",
  );

  // 3. Omitting baseImage with recomputed hash must also be refused on automatic recovery.
  const omittedBaseImageRaw = tamperJournal(
    sample.journal,
    (c) => {
      const next = { ...c } as Record<string, unknown>;
      delete next["baseImage"];
      return next as unknown as ProjectJournalCapture;
    },
    true,
  );
  records.clear();
  values.clear();
  seedV126Base(records, sample);
  values.set(sample.journalKey, omittedBaseImageRaw);
  assert.equal(
    (await loadAuthoredGame(sample.projectId))!.generation,
    1,
    "automatic recovery must refuse a journal with omitted baseImage",
  );
});
