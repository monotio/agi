import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readGameZip } from "../src/archive/gameZip.ts";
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
import { openContainer } from "../../src/container/container.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";

/**
 * The first released archive formats, as the 1.0 app wrote them: a Game and
 * a Project download of the bundled tutorial after a short play session
 * (a walk, a command, an autosave). They are never regenerated. Every later
 * version must keep reading them; a format change that cannot is a new
 * version with a migration, and these bytes stay as its input.
 */
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`./formats/${name}`, import.meta.url)));

/** A ZIP member's text, walking the local headers (the writer stores, never deflates). */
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
  const envelope = JSON.parse(member(zip, "PROJECT.JSON"));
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
