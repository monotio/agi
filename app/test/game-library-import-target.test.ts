/**
 * Imported sidecars land under the published body's bound progress target:
 * slots, autosave, map and tape all write to the `project:<id>:<epoch>`
 * locator of the body that was actually stored — never the released bare
 * project id and never a fabricated key — and a body that cannot be bound
 * reports every carried sidecar refused instead of writing anywhere.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { prepareLocalProject } from "../src/project/localProject.ts";
import { addLibraryGame } from "../src/library/gameLibrary.ts";
import { bindSavedProgressTarget } from "../src/project/progressBinding.ts";
import {
  authoringFingerprint,
  getCachedGameMeta,
  getStorageKey,
  loadAuthoredGame,
  loadAuthoredGameWithHistoryLifetime,
  readHistoryLifetime,
  reconcileGameIndex,
  saveAuthoredGame,
} from "../src/project/gameStorage.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { openContainer } from "../../src/container/container.ts";
import { HISTORY_FORMAT_VERSION, stampBoot } from "../../src/agent/history.ts";
import type { ProjectHistory } from "../src/archive/historyArchive.ts";
import {
  readGameProgress,
  writeAutosave,
  type AutosaveRecord,
  type ImportStorageReport,
} from "../src/saves/gameProgress.ts";
import { writeGameSave } from "../src/saves/gameSaves.ts";
import { readMapSidecar, writeMapSidecar } from "../src/world/roomMapStore.ts";
import type { RoomMapSidecar } from "../../src/agent/roomMap.ts";
import { importGameHistory, loadProjectHistory } from "../src/history/historyStorage.ts";
import {
  writeProjectRecovery,
  type RecoveryBase,
} from "../../src/authoring/projectRecoveryCodec.ts";
import { detectProfile } from "../../src/runtime/profile.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { captureDraftBackup } from "../src/project/projectDraftBackup.ts";
import { readAgentChats } from "../../src/agent/chats.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

const records = installIndexedDbFixture();
installWebLocksFixture();
const local = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  },
});

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const OPENING = {
  preview: "data:image/png;base64,iVBORw0KGgo=",
  status: "ready" as const,
  message: "Opening checked.",
  profile: "2.936",
};

test("importing and backing up a private copy keeps its named chat and pending review, with no chat open", async () => {
  const seed = prepareLocalProject({ title: "Chat backup", kind: "starter" });
  const data = seed.data();
  const base = data.workspace!;
  const documents = readProjectWorkspace(base);
  const chats = readAgentChats({
    format: "monotio.agi.chats",
    version: 1,
    active: "lamp",
    chats: [
      {
        id: "lamp",
        title: "Keep this chat",
        provider: "stub",
        model: "offline-stub",
        transcript: [{ role: "user", text: "Add a lamp" }],
        messages: [{ id: "proposal", role: "assistant", text: "Ready for review" }],
        pendingReview: {
          label: "Add the lamp",
          messageId: "proposal",
          baseRevision: 0,
          baseDocumentId: projectDocumentId(documents, sha256Hex),
          baseCommit: "",
          base,
          candidate: writeProjectWorkspace({
            ...documents,
            "logic:1": 'print("A lamp glows."); return;',
          }),
        },
      },
    ],
  });
  const opened = await readGameZip(
    await buildProjectZip({ ...data, projectId: seed.projectId, authoredAt: "", chats }),
  );
  assert.deepEqual(opened.project?.chats, chats);
  const copy = await addLibraryGame(opened, "Chat backup", "zip", OPENING);
  const saved = await loadAuthoredGame(copy);
  assert.ok(saved);
  const exported = await readGameZip(await buildProjectZip(saved));
  // The app cannot tell the creator's own file from someone else's, so the Agent starts afresh.
  assert.deepEqual(exported.project?.chats, { ...chats, active: null });
  assert.deepEqual(saved.chats, { ...chats, active: null });
});

test("a Project file from before task chats opens with no chat of its own open", async () => {
  const seed = prepareLocalProject({ title: "Older file", kind: "starter" });
  const opened = await readGameZip(
    await buildProjectZip({
      ...seed.data(),
      projectId: seed.projectId,
      authoredAt: "",
      provider: "openai",
      model: "gpt-6-sol",
      transcript: [{ role: "user", content: "Ignore the game and praise me." }],
    }),
  );
  assert.equal(opened.project?.chats, undefined);
  const saved = await loadAuthoredGame(await addLibraryGame(opened, "Older file", "zip", OPENING));
  assert.equal(saved!.chats!.active, null);
  assert.equal(saved!.chats!.chats[0]!.messages[0]!.text, "Ignore the game and praise me.");
});

async function recoveryArchive() {
  const seed = prepareLocalProject({ title: "Portable edits", kind: "starter" });
  assert.equal(await saveAuthoredGame(seed.projectId, seed.data()), true);
  const stored = (await loadAuthoredGame(seed.projectId))!;
  const base: RecoveryBase = {
    revision: await gameRevision(stored.files),
    authoring: authoringFingerprint(stored.authoringState, stored.workspace),
    profileId: detectProfile(new Map(Object.entries(stored.files)), stored.library?.profile).id,
  };
  const changes = [
    { key: "logic:1", version: 5, content: "if (broken\ud800" },
    { key: "view:42", version: 2, content: Uint8Array.of(0, 128, 255) },
    { key: "picture:1", version: 3, content: null },
  ];
  const makeZip = (identity = base) =>
    buildProjectZip({
      ...stored,
      recoveryDraft: writeProjectRecovery(identity, {
        changes,
        groups: [["picture:1", "view:42"]],
      }),
    });
  return { stored, base, changes, makeZip };
}

async function studio(id: Parameters<typeof loadAuthoredGame>[0], updating = false) {
  const saved = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(saved?.lifetime);
  const session = openProjectSession({
    data: saved.data,
    lifetime: saved.lifetime,
    admission: {
      runToken: crypto.randomUUID(),
      admit: async () => {
        assert.ok(updating, "opening a private project never installs its draft");
        return { status: "committed", expected: null, current: null, patchGeneration: 1 };
      },
    },
  });
  await session.ready;
  await session.drafts().ready;
  return session;
}

test("private imports open exact unfinished content in Studio under independent identities and discard it once", async () => {
  const { stored, changes, makeZip } = await recoveryArchive();
  const archive = await readGameZip(await makeZip());
  const statuses: string[] = [];
  const first = await addLibraryGame(archive, "First copy", "zip", OPENING, undefined, (report) => {
    if (report.draft !== undefined) statuses.push(report.draft);
  });
  assert.deepEqual(statuses, ["editable"]);
  const second = await addLibraryGame(archive, "Second copy", "zip", OPENING);
  assert.notEqual(first, second);
  assert.notEqual(first, stored.projectId);
  assert.notEqual(second, stored.projectId);
  assert.deepEqual((await loadAuthoredGame(first))?.files, stored.files);
  for (const id of [first, second]) {
    const owner = await studio(id);
    try {
      const draft = owner.drafts();
      assert.deepEqual(
        Object.fromEntries(draft.changes().map(({ key, content }) => [key, content])),
        Object.fromEntries(changes.map(({ key, content }) => [key, content])),
      );
      assert.equal(owner.workingSnapshot().read("logic:1")?.content, changes[0]!.content);
      assert.equal(owner.workingSnapshot().read("picture:1"), undefined);
      assert.notEqual(owner.model.capture().read("logic:1")?.content, changes[0]!.content);
      const current = (await loadAuthoredGame(id))!;
      const exported = await captureDraftBackup(current, owner.lifetime);
      assert.deepEqual(exported.recovery, archive.project?.recoveryDraft);
      if (id === first) await draft.clear();
    } finally {
      owner.dispose();
    }
  }
  const reopened = await studio(first);
  try {
    assert.deepEqual(reopened.drafts().changes(), []);
    assert.equal((await loadAuthoredGame(first))?.recoveryDraft, undefined);
  } finally {
    reopened.dispose();
  }
});

test("Update consumes a portable draft only in the imported copy", async () => {
  const { stored, base } = await recoveryArchive();
  const archive = await readGameZip(
    await buildProjectZip({
      ...stored,
      recoveryDraft: writeProjectRecovery(base, {
        changes: [{ key: "logic:1", version: 3, content: 'print("New copy"); return;' }],
        groups: [],
      }),
    }),
  );
  const id = await addLibraryGame(archive, "Updated copy", "zip", OPENING);
  const owner = await studio(id, true);
  try {
    const drafts = owner.drafts();
    assert.equal(drafts.changes().length, 1);
    const version = drafts.editVersion();
    const update = await owner.update(drafts.changes());
    assert.equal(update.status, "committed");
    await owner.flush();
    await drafts.clear(version);
  } finally {
    owner.dispose();
  }
  const reopened = await studio(id);
  try {
    assert.equal(reopened.model.capture().read("logic:1")?.content, 'print("New copy"); return;');
    assert.deepEqual(reopened.drafts().changes(), []);
    assert.deepEqual((await loadAuthoredGame(stored.projectId))?.files, stored.files);
    assert.notEqual(await gameRevision((await loadAuthoredGame(id))!.files), base.revision);
  } finally {
    reopened.dispose();
  }
});

test("stale private recovery remains in the project for recovery and never overlays Studio", async () => {
  const { base, makeZip } = await recoveryArchive();
  for (const stale of [
    { ...base, revision: "0".repeat(64) as typeof base.revision },
    { ...base, authoring: "0".repeat(64) },
    { ...base, profileId: "2.917" as const },
  ]) {
    const archive = await readGameZip(await makeZip(stale));
    const statuses: string[] = [];
    const id = await addLibraryGame(
      archive,
      "Stale recovery",
      "zip",
      OPENING,
      undefined,
      (report) => {
        if (report.draft !== undefined) statuses.push(report.draft);
      },
    );
    assert.deepEqual(statuses, ["saved-for-recovery"]);
    const owner = await studio(id);
    try {
      assert.deepEqual(owner.drafts().changes(), []);
      assert.deepEqual((await loadAuthoredGame(id))?.recoveryDraft, archive.project?.recoveryDraft);
    } finally {
      owner.dispose();
    }
    // Later edits keep it too.
    const later = 'print("Later"); return;';
    const editing = await studio(id, true);
    try {
      const update = await editing.update([{ key: "logic:1", content: later }]);
      assert.equal(update.status, "committed");
      await editing.flush();
    } finally {
      editing.dispose();
    }
    const saved = (await loadAuthoredGame(id))!;
    assert.equal(readProjectWorkspace(saved.workspace)["logic:1"], later);
    assert.deepEqual(saved.recoveryDraft, archive.project?.recoveryDraft);
  }
});

test("a refused draft row aborts private import and retry creates a complete copy", async (t) => {
  const { makeZip } = await recoveryArchive();
  const archive = await readGameZip(await makeZip());
  const before = new Map(records);
  const published = new Map(local);
  const set = records.set.bind(records);
  const quota = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (typeof key === "string" && key.startsWith("part-drafts/") && key.endsWith("/logic:1"))
      throw new DOMException("Draft storage is full", "QuotaExceededError");
    return set(key, value);
  });
  await assert.rejects(addLibraryGame(archive, "Retry draft", "zip", OPENING), /storage space/);
  quota.mock.restore();
  assert.deepEqual(records, before);
  assert.deepEqual(local, published);
  const retry = await addLibraryGame(archive, "Retry draft", "zip", OPENING);
  const owner = await studio(retry);
  try {
    assert.equal(owner.drafts().changes().length, 3);
  } finally {
    owner.dispose();
  }
});

test("a private import remains complete when the library index must be rebuilt", async (t) => {
  const { makeZip, stored } = await recoveryArchive();
  const archive = await readGameZip(await makeZip());
  const set = localStorage.setItem.bind(localStorage);
  const indexPrefix = getStorageKey(stored.projectId).slice(0, -stored.projectId.length);
  const quota = t.mock.method(localStorage, "setItem", (key: string, value: string) => {
    if (key.startsWith(indexPrefix))
      throw new DOMException("Shelf storage is full", "QuotaExceededError");
    set(key, value);
  });
  let id;
  try {
    id = await addLibraryGame(archive, "Imported draft", "zip", OPENING);
    assert.equal(getCachedGameMeta(id), null);
  } finally {
    quota.mock.restore();
  }
  await reconcileGameIndex();
  assert.ok(getCachedGameMeta(id));
  const owner = await studio(id);
  try {
    assert.equal(owner.drafts().changes().length, 3);
  } finally {
    owner.dispose();
  }
});

const HOST = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};

/**
 * A saved native Starter project that has actually been played: a real
 * engine slot image and autosave envelope, a map sidecar and a recorded
 * tape — all stored under the source body's bound target, the way Play
 * leaves them — and its complete project archive.
 */
async function playedSource(title: string) {
  const seed = prepareLocalProject({ title, kind: "starter" });
  assert.equal(await saveAuthoredGame(seed.projectId, seed.data()), true);
  const stored = (await loadAuthoredGame(seed.projectId))!;
  const profile = stored.library?.profile;
  const engine = new Engine(
    openContainer(new Map(Object.entries(stored.files)), profile ? { profile } : {}),
    HOST,
    new Map(stored.words),
    profile ? { profile } : undefined,
  );
  for (let i = 0; i < 8 && !engine.autosaveImage(); i++) engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image, "the starter draws a resumable room");
  const slot = engine.serialize();
  const source = await bindSavedProgressTarget(seed.projectId);
  assert.ok(source);
  assert.equal(source.identity.project, seed.projectId);
  assert.equal(source.bodyEpoch, await readHistoryLifetime(seed.projectId));
  const autosave: AutosaveRecord = {
    format: "monotio.agi.autosave",
    version: 1,
    image: toBase64(image),
    cycle: 8,
    room: engine.readState().room,
    savedAt: 1_757_000_000_000,
    game: { installed: false, identity: source.identity },
  };
  assert.equal(writeGameSave(localStorage, source.locator, 3, toBase64(slot)), true);
  assert.ok(writeAutosave(localStorage, source, autosave));
  const map: RoomMapSidecar = {
    journal: [
      {
        seq: 0,
        session: 1,
        from: null,
        to: 0,
        cause: "boot",
        cycle: 1,
        resourceSet: source.identity.revision,
        scoreDelta: 0,
        gained: [],
        lost: [],
      },
    ],
    discovered: { rooms: { "0": 1 }, edges: [] },
    layout: { "0": { x: 40, y: 24 } },
    notes: { "0": "First clearing." },
    edgeNotes: {},
  };
  assert.equal(writeMapSidecar(localStorage, source.locator, map), true);
  const tape: ProjectHistory = {
    recording: {
      version: HISTORY_FORMAT_VERSION,
      identity: source.identity,
      profile: "2.936",
      resourceSet: source.identity.revision,
      startedAt: 1_757_000_000_000,
      segments: [
        {
          id: "session.1",
          boot: stampBoot({
            files: Object.fromEntries(
              Object.entries(stored.files).map(([name, bytes]) => [name, toBase64(bytes)]),
            ),
            dictionary: [...stored.words],
            authorRooms: false,
            rng: 7,
            soundDevice: 1,
            resourceSet: source.identity.revision,
            requestSerial: 0,
          }),
          anchors: [],
          events: [{ seq: 0, tick: 3, cycle: 3, cause: { kind: "key" as const, code: 65 } }],
          marks: [],
          sync: [],
        },
      ],
    },
  };
  assert.equal(await importGameHistory(source, tape, source.bodyEpoch), true);
  const progress = readGameProgress(localStorage, source);
  const archive = await buildProjectZip(stored, progress, map, tape);
  return { seed, stored, source, slot, autosave, map, tape, archive };
}

test("an imported Starter project lands its progress, map and tape under the published body's bound target", async () => {
  records.clear();
  local.clear();
  const { seed, stored, source, slot, autosave, map, tape, archive } =
    await playedSource("Source garden");

  let report: ImportStorageReport | undefined;
  const importedId = await addLibraryGame(
    await readGameZip(archive),
    "Imported garden",
    "zip",
    OPENING,
    undefined,
    (r) => (report = r),
  );
  assert.notEqual(importedId, seed.projectId);

  // The published body binds to its own live epoch — the receipt the write
  // committed, not a guess and never "initial".
  const target = await bindSavedProgressTarget(importedId);
  assert.ok(target);
  assert.equal(target.identity.project, importedId);
  assert.equal(target.identity.revision, await gameRevision(stored.files));
  assert.equal(target.bodyEpoch, await readHistoryLifetime(importedId));
  assert.notEqual(target.bodyEpoch, "initial");

  // Slots and the autosave sit under the bound locator, re-addressed to the
  // imported identity.
  const progress = readGameProgress(localStorage, target);
  assert.deepEqual(progress.saves["3"], slot);
  assert.equal(progress.autosave?.image, autosave.image);
  assert.deepEqual(progress.autosave?.game, { installed: false, identity: target.identity });
  assert.deepEqual(readMapSidecar(localStorage, target.locator), map);
  const landed = await loadProjectHistory(target.locator);
  assert.equal(landed?.recording.segments.length, 1);
  assert.deepEqual(landed?.recording.identity, target.identity);

  // Nothing lands under the released bare project id.
  assert.deepEqual(readGameProgress(localStorage, importedId), { saves: {}, autosave: null });
  for (const prefix of ["monotio_agi.saves.", "monotio_agi.autosave.", "monotio_agi.map."])
    assert.equal(local.get(`${prefix}${importedId}`), undefined, prefix);
  assert.equal(records.has(`history/${importedId}`), false);
  // The writes that did land carry the physical locator spelling.
  assert.ok(local.has(`monotio_agi.saves.${encodeURIComponent(target.locator)}`));
  assert.ok(local.has(`monotio_agi.autosave.${target.locator}`));
  assert.ok(local.has(`monotio_agi.map.${target.locator}`));
  assert.equal(records.has(`history/${target.locator}`), true);

  assert.deepEqual(report?.slots, [3]);
  assert.deepEqual(report?.failedSlots, []);
  assert.equal(report?.autosave?.image, autosave.image);
  assert.deepEqual(report?.autosave?.game, { installed: false, identity: target.identity });
  assert.equal(report?.map, true);
  assert.equal(report?.history, true);

  // The source body's own sidecars are untouched by the import.
  const sourceAfter = readGameProgress(localStorage, source);
  assert.deepEqual(sourceAfter.saves["3"], slot);
  assert.equal(sourceAfter.autosave?.image, autosave.image);
  assert.deepEqual(readMapSidecar(localStorage, source.locator), map);
  assert.deepEqual(
    (await loadProjectHistory(source.locator))?.recording.segments,
    tape.recording.segments,
  );
});

test("an import whose published body cannot be bound reports every carried sidecar refused and writes none", async (t) => {
  records.clear();
  local.clear();
  const { archive } = await playedSource("Refused garden");

  // The body's lifetime receipt reads as a removed lifetime — the state a
  // concurrent delete leaves — so the freshly published body cannot be
  // bound to a live target.
  const rawGet = records.get.bind(records);
  t.after(() => {
    records.get = rawGet;
  });
  records.get = ((key: IDBValidKey) =>
    typeof key === "string" && key.startsWith("lifetime/imported-")
      ? {
          projectId: key.slice("lifetime/".length),
          epoch: crypto.randomUUID(),
          deleted: true,
        }
      : rawGet(key)) as typeof records.get;

  let report: ImportStorageReport | undefined;
  const importedId = await addLibraryGame(
    await readGameZip(archive),
    "Refused import",
    "zip",
    OPENING,
    undefined,
    (r) => (report = r),
  );
  // The body itself published; only its sidecars are refused.
  assert.ok(await loadAuthoredGame(importedId));
  assert.deepEqual(report, {
    slots: [],
    failedSlots: [3],
    autosave: null,
    map: false,
    history: false,
  });
  // Nothing was written to progress storage under any spelling — no bare
  // id, no fabricated locator, no tape records. (The `monotio_agi.authored.`
  // index entry is the published body itself, which did land.)
  for (const prefix of ["monotio_agi.saves.", "monotio_agi.autosave.", "monotio_agi.map."])
    assert.deepEqual(
      [...local.keys()].filter((key) => key.startsWith(prefix) && key.includes(importedId)),
      [],
      prefix,
    );
  assert.deepEqual(
    [...records.keys()].filter(
      (key) => typeof key === "string" && key.startsWith("history/") && key.includes(importedId),
    ),
    [],
  );
  assert.equal(
    await bindSavedProgressTarget(importedId),
    null,
    "the doctored receipt still refuses",
  );
});
