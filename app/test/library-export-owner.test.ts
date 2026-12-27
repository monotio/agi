import { waitUntil } from "./async.ts";
import {
  releasedRestartHarness,
  takeReleasedRestart,
  restoreReleasedRestart,
} from "./released-history.ts";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { createWorkerQueries } from "../src/engine/workerQueries.ts";
import { claimProgressWriter } from "../src/saves/progressWriter.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { enterCreateRun, followRooms, returnToPlay } from "../src/worker/resumePoint.ts";
import { detachedEngine } from "../src/worker/roomLaunch.ts";
import { installProjectRestart } from "../src/worker/projectRestart.ts";
import { collectSegments, workerHarness, type WorkerHarness } from "./worker-ctx.ts";
import { decodeSave } from "../../src/runtime/persistence.ts";
/**
 * Project download ownership: a card's private archive must come from one
 * physical owner — the saved body's exact incarnation (project id + body
 * lifetime epoch + full native revision) — with progress, map, history and
 * project evidence read under that owner's typed target, never a bare
 * legacy spelling. A body recreated under the same id while the download
 * prepares must refuse rather than ship a mixed archive.
 *
 * Everything runs against real stored bodies, real assembled resources and
 * the real archive reader; the only seams are the deferred-storage fixture,
 * a fake engine surface the stored path never calls, and the download
 * capture (Blob/anchor) in place of a browser click.
 */
import assert from "node:assert/strict";
import { initialPlace } from "./storageFixture.ts";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { watch } from "vue";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { Engine } from "../../src/runtime/engine.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { readInventoryObjects } from "../../src/authoring/inventory.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { stampBoot, type HistoryBoot } from "../../src/agent/history.ts";
import type { RoomMapSidecar } from "../../src/agent/roomMap.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { gameRevision, updateBootedResources } from "../src/project/gameMetadata.ts";
import type { BootedGame } from "../src/project/gameTypes.ts";
import { bindSavedProgressTarget } from "../src/project/progressBinding.ts";
import { markRemoved } from "../src/project/projectTransaction.ts";
import type { GameIdentity } from "../../src/gameIdentity.ts";
import {
  installedProgressTarget,
  projectProgressTarget,
  type ProgressTarget,
  type ProjectProgressTarget,
} from "../src/project/progressTarget.ts";
import {
  commitProject,
  getCachedGameMeta,
  loadAuthoredGameWithHistoryLifetime,
  removeProjectWithProgress,
  saveAuthoredGame,
  updateAuthoredGameFiles,
} from "../src/project/gameStorage.ts";
import {
  decodeProjectSaveJournal,
  projectSaveJournalKey,
  writeProjectSaveJournal,
} from "../src/project/projectSaveJournal.ts";
import { importGameHistory, type ProjectHistory } from "../src/history/historyStorage.ts";
import { autosaveKey, writeAutosave, type AutosaveRecord } from "../src/saves/gameProgress.ts";
import { writeGameSave } from "../src/saves/gameSaves.ts";
import { emptyMapSidecar, readMapSidecar, writeMapSidecar } from "../src/world/roomMapStore.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import { useGameLifecycle, type GameLifecycleOptions } from "../src/engine/useGameLifecycle.ts";
import type { AiSettingsApi } from "../src/settings/useAiSettings.ts";
import { createShellBridge } from "../src/shell/shellBridge.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import {
  inspectEditableProject,
  storedWorkspaceDocuments,
} from "../src/project/projectWorkspaceSource.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { testProjectId } from "./identity.ts";
/** A game with none of the parts these edits touch. */
const noParts = (): undefined => undefined;

// gameTemplates.ts loads the bundled adventure briefs as `?raw` text — a
// Vite transform Node does not know. The controller paths under test never
// read them, so each resolves to an empty string module. The writer hook
// parks `collectProjectArchiveEntries` mid-flight when a test installs
// `globalThis.__exportOwnerHeldWriter` — the same real await the browser
// crosses while ZIP entries are collected — so a test can recreate or
// remove the owner during genuine asynchronous preparation, not a
// shortcut around it.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith("?raw")) return { url: `test-raw:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("test-raw:"))
      return { format: "module", source: 'export default "";', shortCircuit: true };
    if (!url.endsWith("/src/archive/projectArchiveWriter.ts")) return nextLoad(url, context);
    const result = nextLoad(url, context);
    const source =
      typeof result.source === "string"
        ? result.source
        : result.source instanceof Uint8Array
          ? new TextDecoder().decode(result.source)
          : null;
    if (source === null) return result;
    return {
      format: result.format,
      source:
        source +
        `
;{
  const __collectProjectArchiveEntries = collectProjectArchiveEntries;
  collectProjectArchiveEntries = async (...args) => {
    const gate = globalThis.__exportOwnerHeldWriter;
    if (gate) {
      gate.entered = true;
      await gate.wait;
    }
    return __collectProjectArchiveEntries(...args);
  };
}`,
      shortCircuit: true,
    };
  },
});

/** A gate parked inside the real ZIP writer's entry collection. */
function holdArchiveWriter(): { held(): Promise<void>; release(): void } {
  let release!: () => void;
  const gate = { entered: false, wait: new Promise<void>((resolve) => (release = resolve)) };
  (globalThis as { __exportOwnerHeldWriter?: typeof gate }).__exportOwnerHeldWriter = gate;
  return {
    async held() {
      await waitUntil(() => gate.entered, "the export never reached the writer");
      assert.ok(gate.entered, "the export reached the real writer boundary");
    },
    release: () => {
      Reflect.deleteProperty(globalThis, "__exportOwnerHeldWriter");
      release();
    },
  };
}

const { createGameLibrary } = await import("../src/library/useGameLibrary.ts");

const records = installIndexedDbFixture();
installWebLocksFixture();

function installLocalStorage(t: { after(callback: () => void): void }): void {
  const values = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return values.size;
      },
      key(index: number) {
        return [...values.keys()][index] ?? null;
      },
      getItem(key: string): string | null {
        return values.get(key) ?? null;
      },
      setItem(key: string, value: string): void {
        values.set(key, value);
        Object.defineProperty(this, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value,
        });
      },
      removeItem(key: string): void {
        values.delete(key);
        Reflect.deleteProperty(this, key);
      },
      clear(): void {
        values.clear();
      },
    },
  });
}

/** The anchor click becomes a captured download the test decodes itself. */
function installDownloads(t: { after(callback: () => void): void }): {
  downloads: { name: string; bytes: () => Promise<Uint8Array> }[];
} {
  const downloads: { name: string; bytes: () => Promise<Uint8Array> }[] = [];
  const urls = new Map<string, Blob>();
  const createUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const revokeUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => {
    if (createUrl) Object.defineProperty(URL, "createObjectURL", createUrl);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (revokeUrl) Object.defineProperty(URL, "revokeObjectURL", revokeUrl);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else Reflect.deleteProperty(globalThis, "document");
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: (blob: Blob) => {
      const url = `download://${downloads.length + urls.size}`;
      urls.set(url, blob);
      return url;
    },
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: () => {},
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement() {
        const anchor = {
          href: "",
          download: "",
          click(): void {
            const blob = urls.get(anchor.href);
            assert.ok(blob !== undefined, "the anchor carries the produced archive");
            downloads.push({
              name: anchor.download,
              bytes: async () => new Uint8Array(await blob.arrayBuffer()),
            });
          },
        };
        return anchor;
      },
    },
  });
  return { downloads };
}

/** Stored-body teardown with an inert storage, mirroring the pending-offer suite. */
function cleanupAfter(t: { after(callback: () => void): void }): {
  later(fn: () => Promise<unknown>): void;
} {
  const queue: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
        clear: () => {},
      },
    });
    try {
      for (const run of queue) await run();
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
  return { later: (fn) => queue.push(fn) };
}

const HOST = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
};

/**
 * A hand-computed empty OBJECT under "Avis Durgan": the plaintext image is
 * `[0, 0, 0xff]` (empty u16 name table, terminating free byte 255), XORed
 * with the key's first three bytes `0x41 0x76 0x69`. The writer's
 * supplyInventory synthesis must never add a second one.
 */
const EMPTY_OBJECT = Uint8Array.of(0x41, 0x76, 0x96);

/** A real assembled v2 game: container bytes plus the shared vocabulary file. */
function gameContainer(
  source = "load.pic(v0); draw.pic(v0); show.pic(); accept.input(); return;",
): { container: ReturnType<typeof createContainer>; files: Record<string, Uint8Array> } {
  const container = createContainer();
  container.putResource("picture", 0, Uint8Array.of(0xff));
  container.putResource("logic", 0, assembleLogic(source, { dictionary: new Map() }).payload);
  container.putFile("OBJECT", EMPTY_OBJECT);
  container.putFile("WORDS.TOK", buildWordsTok([]));
  return { container, files: Object.fromEntries(container.files) };
}
assert.deepEqual(
  readInventoryObjects(EMPTY_OBJECT, PROFILES["2.936"]),
  [],
  "the hand-computed OBJECT is a real encrypted empty inventory",
);

/** Real checkpoint material for one assembled game, produced by a real Engine. */
function playOnce(container: ReturnType<typeof createContainer>): {
  slot: string;
  autosaveImage: string;
} {
  const engine = new Engine(container, HOST);
  engine.tick();
  const slot = engine.serialize();
  const image = engine.autosaveImage();
  assert.ok(image !== null, "the fixture game must reach a resumable boundary");
  return { slot: bytesToB64(slot), autosaveImage: bytesToB64(image) };
}

function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A real autosave record that embeds its target's own identity. */
function autosaveFor(target: ProgressTarget, room: number, image: string): AutosaveRecord {
  return {
    format: "monotio.agi.autosave",
    version: 1,
    image,
    cycle: room * 10,
    room,
    savedAt: 1_700_000_000_000 + room,
    game: { installed: target.kind === "installed", identity: target.identity },
  };
}

const BOOT: HistoryBoot = stampBoot({
  files: { "VOL.0": "eA==" },
  dictionary: [],
  authorRooms: false,
  rng: 7,
  soundDevice: 1,
  resourceSet: "rev-1",
  requestSerial: 0,
});

function importedTape(target: ProgressTarget): ProjectHistory {
  return {
    recording: {
      version: 1,
      identity: target.identity,
      profile: "2.936",
      resourceSet: "rev-1",
      startedAt: 1_757_000_000_000,
      segments: [{ id: "imp.s1", boot: BOOT, anchors: [], events: [], marks: [], sync: [] }],
    },
  };
}

function mapWith(note: string): RoomMapSidecar {
  return { ...emptyMapSidecar(), notes: { "7": note } };
}

/** The stored sidecar the real roomMap returns for a target it has not loaded. */
function storedSidecar(target: string): RoomMapSidecar {
  try {
    return readMapSidecar(localStorage, target);
  } catch {
    return emptyMapSidecar();
  }
}

/**
 * The smallest EngineApi surface the stored-download path reaches. Every
 * worker/live method is inert here: a card export never pauses the engine,
 * flushes autosave or queries a worker.
 */
function fakeEngine(): EngineApi {
  const api = {
    state: {
      installedGames: [] as never[],
      powerUp: { busy: false },
      phase: "idle",
      profile: null,
      staleTab: false,
      walkthrough: { active: false },
    },
    resumeAudio: () => Promise.resolve(),
    bootGame: () => Promise.resolve(),
    bootAuthoredGame: () => Promise.resolve(),
    resumeLastGame: () => Promise.resolve(true),
    resumeFromRecord: () => Promise.resolve(true),
    startOver: () => Promise.resolve(),
    currentGame: () => null,
    getBootedGame: () => null,
    flushAutosave: () => Promise.resolve(true),
    exportCurrentGame: () => Promise.reject(new Error("unused")),
    pauseEngine: () => {},
    resumeEngine: () => {},
    drainHistoryCommits: () => Promise.resolve(),
    recoverHistory: () => Promise.resolve({ batches: [], boot: null, cycle: 0, room: 0 }),
    roomMap: { storedSidecar },
  } as unknown as EngineApi;
  return api;
}

const ai = {
  llmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
  openAiSettings: () => {},
  aiConfigured: { value: true },
} as unknown as AiSettingsApi;

function library(engine: EngineApi): ReturnType<typeof createGameLibrary> {
  return createGameLibrary(engine, ai, createShellBridge());
}

/**
 * A live engine surface that answers as one real runtime. `game.booted` is
 * the runtime's own boot object — the same reference the controller must
 * still hold at the download boundary — and `recoverHistory` replays a
 * HistoryBoot stamped on the container bytes the runtime actually booted,
 * with a checkpoint image a real Engine produced. Swap `game.booted` to
 * move the runtime, or override `exportTarget` to make the worker answer
 * for another binding.
 */
function liveEngine(opts: {
  files: Record<string, Uint8Array>;
  image: string;
  target: ProgressTarget | undefined;
  installed?: { folder: string; hash?: string; alias?: string };
  parent?: GameIdentity;
  projectId?: string;
  title?: string;
  words?: [string, number][];
  authoredGame?: Record<string, unknown>;
  generation?: number;
  library?: { profile?: string; revision?: string; source?: string };
  bootFiles?: Record<string, Uint8Array>;
  bootDictionary?: [string, number][];
  bootProfile?: string;
  cycle?: number;
  room?: number;
  flush?: () => Promise<boolean>;
  exportTarget?: ProgressTarget | undefined;
}): { engine: EngineApi; game: { booted: object | null } } {
  const revision = computeResourceRevision(opts.files);
  const projectId = opts.installed
    ? opts.target!.identity.project
    : (opts.projectId ?? opts.target?.identity.project ?? testProjectId("live"));
  const data = {
    projectId,
    title: opts.title ?? "Live game",
    provider: "stub",
    model: "2.936",
    authoredAt: "",
    files: opts.files,
    words: opts.words ?? [],
    ...(opts.generation !== undefined ? { generation: opts.generation } : {}),
    ...(opts.library ? { library: opts.library } : {}),
  };
  const game = {
    booted: {
      installed: opts.installed !== undefined,
      title: opts.title ?? "Live game",
      revision,
      files: opts.files,
      words: opts.words ?? [],
      progressTarget: opts.target,
      // A saved game keeps the lifetime it was stored in, also after its removal.
      historyLifetime: opts.target?.kind === "project" ? opts.target.bodyEpoch : null,
      ...(opts.parent ? { parent: opts.parent } : {}),
      ...(opts.installed
        ? { folder: opts.installed.folder, hash: opts.installed.hash, alias: opts.installed.alias }
        : { projectId, authoredGame: opts.authoredGame ?? data }),
    } as object | null,
  };
  const boot = stampBoot({
    files: Object.fromEntries(
      Object.entries(opts.bootFiles ?? opts.files).map(([name, bytes]) => [
        name,
        bytesToB64(bytes),
      ]),
    ),
    dictionary: opts.bootDictionary ?? [],
    authorRooms: false,
    ...(opts.bootProfile ? { profile: opts.bootProfile as never } : {}),
    image: opts.image,
    rng: 7,
    soundDevice: 1,
    resourceSet: "rev-1",
    requestSerial: 0,
  });
  const engine = {
    state: {
      installedGames: [] as never[],
      powerUp: { busy: false },
      phase: "running",
      profile: "2.936",
      staleTab: false,
      walkthrough: { active: false },
    },
    resumeAudio: () => Promise.resolve(),
    bootGame: () => Promise.resolve(),
    bootAuthoredGame: () => Promise.resolve(),
    resumeLastGame: () => Promise.resolve(true),
    resumeFromRecord: () => Promise.resolve(true),
    startOver: () => Promise.resolve(),
    // currentGame hands back a fresh DTO each call, like production —
    // nothing downstream may lean on its object identity.
    currentGame: () => (game.booted === null ? null : { ...(game.booted as object) }),
    getBootedGame: () => game.booted,
    flushAutosave: opts.flush ?? (() => Promise.resolve(true)),
    exportCurrentGame: () =>
      Promise.resolve({
        data: {
          ...data,
          ...(game.booted as { files: Record<string, Uint8Array>; title: string }),
          projectId,
        },
        progressKey: opts.target?.locator ?? projectId,
        progressTarget: "exportTarget" in opts ? opts.exportTarget : opts.target,
        notes: [],
      }),
    pauseEngine: () => {},
    resumeEngine: () => {},
    drainHistoryCommits: () => Promise.resolve(),
    recoverHistory: () =>
      Promise.resolve({ batches: [], boot, cycle: opts.cycle ?? 4, room: opts.room ?? 9 }),
    roomMap: { storedSidecar },
  } as unknown as EngineApi;
  return { engine, game };
}

/** A real host checkpoint image for these exact playable bytes. */
function checkpointImage(files: Record<string, Uint8Array>): string {
  const engine = new Engine(openContainer(new Map(Object.entries(files))), HOST);
  engine.tick();
  const image = engine.autosaveImage();
  assert.ok(image !== null, "the fixture game must reach a resumable boundary");
  return bytesToB64(image);
}

test("a stored project archive carries only the card's own physical sidecars", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { container, files } = gameContainer();
  const { slot, autosaveImage } = playOnce(container);
  const id = testProjectId("export-owner");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Owner game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  // The owner's own records, each under the bound locator.
  assert.ok(writeAutosave(localStorage, target, autosaveFor(target, 7, autosaveImage)));
  assert.equal(writeGameSave(localStorage, target.locator, 2, slot), true);
  assert.equal(writeMapSidecar(localStorage, target.locator, mapWith("own map")), true);
  assert.equal(await importGameHistory(target, importedTape(target)), true);

  // Look-alike records under the released bare-id spelling and a retired
  // epoch: a download must not reach either.
  const decoy = autosaveFor(target, 99, autosaveImage);
  localStorage.setItem(autosaveKey(id), JSON.stringify(decoy));
  assert.equal(writeGameSave(localStorage, id, 5, slot), true);
  assert.equal(writeMapSidecar(localStorage, id, mapWith("not this map")), true);
  const retired = projectProgressTarget(
    id,
    target.identity.revision,
    "11111111-2222-4333-8444-555555555555",
  );
  assert.ok(retired !== null && retired.locator !== target.locator);

  const engine = fakeEngine();
  let mapReady = false;
  Object.defineProperty(engine, "roomMap", {
    get: () => (mapReady ? { storedSidecar } : null),
  });
  const lib = library(engine);
  mapReady = true;
  await lib.onExportLibraryGame(meta, "project");
  assert.equal(lib.exportRefusal.value, "", "the private download completed without notes");
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0]!.name, "Owner game-project.zip");
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.deepEqual(opened.progress?.saves["2"] === undefined, false);
  assert.equal(
    opened.progress?.saves["5"],
    undefined,
    "a slot written under the bare legacy id is not this body's",
  );
  assert.equal(opened.progress?.autosave?.room, 7);
  assert.equal(opened.progress?.autosave?.game.installed, false);
  assert.equal(opened.progress?.autosave?.game.identity.project, id);
  assert.equal(opened.progress?.autosave?.game.identity.revision, await gameRevision(files));
  assert.equal(opened.map?.notes["7"], "own map");
  assert.equal(opened.history?.recording.segments.map((s) => s.id).join(","), "imp.s1");
  assert.equal(opened.backupWarning, undefined, "a complete backup carries no warning");
});

test("a project backup keeps unfinished edits separate, including across Undo and a concurrent flush", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("export-draft-undo");
  const saved = "Saved notes";
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Draft backup",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
      workspace: writeProjectWorkspace({ notes: saved }),
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const meta = getCachedGameMeta(id);
  assert.ok(meta);
  const body = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(body);
  const image = projectDocumentId(
    storedWorkspaceDocuments(body.data, inspectEditableProject(body.data)),
    sha256Hex,
  );
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: id,
    lifetime: target.bodyEpoch,
    currentImage: () => image,
    read: () => saved,
    // The test flushes by itself; a slow download must not let the timer do it first.
    delay: 60_000,
  });
  t.after(() => drafts.dispose());
  await drafts.ready;
  const lib = library(fakeEngine());
  drafts.stage([{ key: "notes", content: "Unsaved notes" }]);
  await drafts.flush();
  await lib.onExportLibraryGame(meta, "project");
  const first = await readGameZip(await downloads[0]!.bytes());
  assert.deepEqual(first.project?.workspace?.documents, [
    { key: "notes", content: { type: "text", text: saved } },
  ]);
  assert.deepEqual(first.project?.recoveryDraft?.documents, [
    { key: "notes", version: 1, content: { type: "text", text: "Unsaved notes" } },
  ]);
  assert.equal(first.backupWarning, undefined);
  assert.equal(lib.exportRefusal.value, "");

  assert.equal(drafts.undo(), true);
  const journalKey = localStorage.key(localStorage.length - 1)!;
  const undoJournal = localStorage.getItem(journalKey);
  assert.ok(journalKey.startsWith(`monotio_agi.part-drafts/${id}/`));
  assert.ok(undoJournal);
  await lib.onExportLibraryGame(meta, "project");
  assert.equal(lib.exportRefusal.value, "", "the Undo journal supersedes the older stored edit");
  assert.equal((await readGameZip(await downloads[1]!.bytes())).project?.recoveryDraft, undefined);
  assert.equal(
    localStorage.getItem(journalKey),
    undoJournal,
    "backup leaves the journal untouched",
  );
  await drafts.flush();
  assert.deepEqual(drafts.changes(), [{ key: "notes", content: saved }]);
  await lib.onExportLibraryGame(meta, "project");
  assert.equal(lib.exportRefusal.value, "");
  assert.equal((await readGameZip(await downloads[2]!.bytes())).backupWarning, undefined);

  drafts.stage([{ key: "notes", content: "New unsaved notes" }]);
  const pendingJournal = localStorage.getItem(journalKey);
  assert.ok(pendingJournal);
  const draftKey = `part-drafts/${id}/notes`;
  const get = records.get.bind(records);
  const concurrentFlush = t.mock.method(records, "get", (key: IDBValidKey) => {
    const snapshot = get(key);
    if (key === draftKey && localStorage.getItem(journalKey) === pendingJournal) {
      // Another tab publishes the pending receipt after this backup's snapshot.
      records.set(draftKey, { ...JSON.parse(pendingJournal), content: "New unsaved notes" });
      localStorage.removeItem(journalKey);
    }
    return snapshot;
  });
  await lib.onExportLibraryGame(meta, "project");
  concurrentFlush.mock.restore();
  assert.equal(
    localStorage.getItem(journalKey),
    null,
    "the flush removed its journal during backup",
  );
  const flushed = await readGameZip(await downloads[3]!.bytes());
  assert.deepEqual(flushed.project?.recoveryDraft?.documents[0]?.content, {
    type: "text",
    text: "New unsaved notes",
  });
  assert.equal(flushed.backupWarning, undefined);

  localStorage.setItem(journalKey, JSON.stringify({ ...JSON.parse(undoJournal), version: 2 }));
  await lib.onExportLibraryGame(meta, "project");
  assert.match(lib.exportRefusal.value, /Drafts could not be checked/);
});

// A Project file holds the game and the unsaved edits that fit it. An edit that waits for the
// creator's choice stays in the browser, and the download names its part.
for (const from of ["Home", "Create"] as const)
  test(`a Project file from ${from} names the part whose unsaved edit waits and carries the other unsaved edits`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const source = "load.pic(v0); draw.pic(v0); show.pic(); accept.input(); return;";
    const { files } = gameContainer(source);
    const id = testProjectId(`export-waiting-edit-${from}`);
    const save = (notes: string) =>
      saveAuthoredGame(id, {
        title: "Waiting edit",
        provider: "stub",
        model: "offline-stub",
        files,
        words: [],
        workspace: writeProjectWorkspace({ notes, "logic:0": source }),
      });
    assert.equal(await save("Saved notes"), true);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    cleanup.later(() => removeProjectWithProgress(target, []));
    const body = await loadAuthoredGameWithHistoryLifetime(id);
    assert.ok(body);
    const documents = storedWorkspaceDocuments(body.data, inspectEditableProject(body.data));
    const drafts = openProjectDrafts({
      place: initialPlace,
      projectId: id,
      lifetime: target.bodyEpoch,
      currentImage: () => projectDocumentId(documents, sha256Hex),
      read: (key) => documents[key],
    });
    await drafts.ready;
    const mine = `// mine\n${source}`;
    drafts.stage([{ key: "notes", content: "My notes" }]);
    drafts.stage([{ key: "logic:0", content: mine }]);
    await drafts.flush();
    drafts.dispose();
    // The game's Notes change while the project is closed. LOGIC 0 stays as it was.
    assert.equal(await save("The game's notes"), true);

    let exportNote: () => string;
    if (from === "Home") {
      const lib = library(fakeEngine());
      exportNote = () => lib.exportRefusal.value;
      await lib.onExportLibraryGame(getCachedGameMeta(id)!, "project");
    } else {
      // Create has the project open: Notes waits there, and LOGIC 0 shows as an unsaved edit.
      const stored = await loadAuthoredGameWithHistoryLifetime(id);
      assert.ok(stored?.lifetime);
      const { engine, game } = liveEngine({
        files,
        image: checkpointImage(files),
        target,
        projectId: id,
        generation: stored.data.generation ?? 0,
      });
      const session = openProjectSession({
        data: stored.data,
        lifetime: stored.lifetime,
        admission: {
          runToken: "export-waiting-edit",
          admit: async () => assert.fail("Downloading must never apply a draft"),
        },
      });
      t.after(() => session.dispose());
      const lifecycle = useGameLifecycle({
        state: engine.state,
        authoring: { getSession: () => null, assembleExportData: (data: object) => data },
        getDraftSession: () => session,
        flushProject: async (includeDrafts: boolean) => {
          if (includeDrafts) await session.drafts().flush();
          await session.flush();
        },
        link: { query: async () => files },
      } as unknown as GameLifecycleOptions);
      lifecycle.setBootedGame(game.booted as BootedGame);
      engine.exportCurrentGame = lifecycle.exportCurrentGame;
      await session.drafts().ready;
      assert.deepEqual(session.drafts().status().waiting, ["notes"]);
      assert.deepEqual(session.drafts().changes(), [{ key: "logic:0", content: mine }]);
      const lib = library(engine);
      exportNote = () => lib.exportRefusal.value;
      await lib.onExportAgiZip(true, "project");
    }
    assert.equal(downloads.length, 1, exportNote());
    const archive = await readGameZip(await downloads[0]!.bytes());
    assert.deepEqual(archive.project?.recoveryDraft?.documents, [
      { key: "logic:0", version: 1, content: { type: "text", text: mine } },
    ]);
    assert.equal(
      exportNote(),
      "Downloaded the game. This file leaves out your unsaved edit to Notes, which waits for your choice. Open the project in Create to choose, or use Download unsaved edits there.",
    );
    assert.match(archive.backupWarning ?? "", /incomplete/i);
    assert.equal(
      (records.get(`part-drafts/${id}/notes`) as { content: string }).content,
      "My notes",
      "the waiting edit stays in the browser",
    );
  });

for (const duringArchive of [false, true])
  test(`Home marks a backup incomplete when an accepted update remains in recovery${duringArchive ? " after the ZIP writer starts" : ""}`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const id = testProjectId(`export-accepted-update-${duringArchive}`);
    const before = "return;";
    const after = 'print("Accepted but awaiting storage"); return;';
    const initial = {
      projectId: id,
      commitId: "before",
      workspaceId: "editor",
      buildId: "a".repeat(64),
      expected: null,
      documents: [{ key: "logic:0", version: 1 }],
      data: {
        title: "Accepted update",
        files: gameContainer(before).files,
        words: [],
        workspace: writeProjectWorkspace({ "logic:0": before }),
      },
    };
    const committed = await commitProject(initial);
    assert.ok(committed);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    cleanup.later(() => removeProjectWithProgress(target, []));
    const set = records.set.bind(records);
    const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === id) throw new DOMException("Project storage full", "QuotaExceededError");
      return set(key, value);
    });
    const key = projectSaveJournalKey(id, "closed-tab");
    const journalUpdate = () =>
      writeProjectSaveJournal(localStorage, key, [
        {
          attempted: true,
          request: {
            ...initial,
            commitId: "after",
            expected: committed.receipt.saved,
            documents: [{ key: "logic:0", version: 2 }],
            data: {
              ...initial.data,
              files: gameContainer(after).files,
              workspace: writeProjectWorkspace({ "logic:0": after }),
            },
          },
        },
      ]);
    const lib = library(fakeEngine());
    const meta = getCachedGameMeta(id)!;
    if (duringArchive) {
      const writer = holdArchiveWriter();
      const exporting = lib.onExportLibraryGame(meta, "project");
      try {
        await writer.held();
        journalUpdate();
      } finally {
        writer.release();
      }
      await exporting;
    } else {
      journalUpdate();
      await lib.onExportLibraryGame(meta, "project");
    }
    assert.equal(downloads.length, 1, lib.exportRefusal.value);
    const incomplete = await readGameZip(await downloads[0]!.bytes());
    assert.deepEqual(incomplete.project?.workspace?.documents[0]?.content, {
      type: "text",
      text: before,
    });
    assert.match(incomplete.backupWarning ?? "", /incomplete/i);
    assert.match(lib.exportRefusal.value, /pending updates.*recover/i);
    const raw = localStorage.getItem(key);
    assert.ok(raw);
    assert.deepEqual(
      decodeProjectSaveJournal(raw)[0]?.request?.data.workspace,
      writeProjectWorkspace({ "logic:0": after }),
    );

    refuse.mock.restore();
    await lib.onExportLibraryGame(meta, "project");
    assert.equal(downloads.length, 2, lib.exportRefusal.value);
    const complete = await readGameZip(await downloads[1]!.bytes());
    assert.deepEqual(complete.project?.workspace?.documents[0]?.content, {
      type: "text",
      text: after,
    });
    assert.equal(complete.backupWarning, undefined);
    assert.equal(localStorage.getItem(key), null);
  });

for (const duringFinalRead of [false, true])
  test(`Home omits an unconfirmed draft when another tab holds the project's editor lock${duringFinalRead ? " during the final storage reads" : ""}`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const id = testProjectId(`export-unconfirmed-tab-draft-${duringFinalRead}`);
    assert.equal(await saveAuthoredGame(id, { title: "Other tab", files, words: [] }), true);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    cleanup.later(() => removeProjectWithProgress(target, []));
    const body = await loadAuthoredGameWithHistoryLifetime(id);
    assert.ok(body);
    const image = projectDocumentId(
      storedWorkspaceDocuments(body.data, inspectEditableProject(body.data)),
      sha256Hex,
    );
    const writer = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId: id,
      lifetime: target.bodyEpoch,
      currentImage: () => image,
    });
    await writer.ready;
    writer.stage([{ key: "notes", content: "Earlier draft" }]);
    const journal = localStorage.key(localStorage.length - 1)!;
    const raw = localStorage.getItem(journal);
    assert.ok(raw?.includes("Earlier draft"));
    writer.dispose();
    const owner = journal.slice(0, journal.lastIndexOf("/"));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let otherTab: Promise<void> | undefined;
    const openOtherTab = () => {
      otherTab = navigator.locks.request(owner, () => {
        entered.resolve();
        return release.promise;
      });
    };
    const lib = library(fakeEngine());
    const meta = getCachedGameMeta(id)!;
    try {
      if (duringFinalRead) {
        const archive = holdArchiveWriter();
        const exporting = lib.onExportLibraryGame(meta, "project");
        try {
          await archive.held();
          const get = records.get.bind(records);
          let bodyReads = 0;
          t.mock.method(records, "get", (key: IDBValidKey) => {
            if (key === id && ++bodyReads === 2) openOtherTab();
            return get(key);
          });
        } finally {
          archive.release();
        }
        await exporting;
        assert.ok(otherTab, "the second body read opened the other editor");
      } else {
        openOtherTab();
        await entered.promise;
        await lib.onExportLibraryGame(meta, "project");
      }
      assert.equal(downloads.length, 1, lib.exportRefusal.value);
      const incomplete = await readGameZip(await downloads[0]!.bytes());
      assert.match(incomplete.backupWarning ?? "", /incomplete/i);
      assert.match(lib.exportRefusal.value, /download.*from Create/i);
      assert.equal(incomplete.project?.recoveryDraft, undefined);
      assert.equal(localStorage.getItem(journal), raw);
    } finally {
      release.resolve();
      await otherTab;
    }
    await lib.onExportLibraryGame(meta, "project");
    const complete = await readGameZip(await downloads[1]!.bytes());
    assert.equal(complete.backupWarning, undefined);
    assert.deepEqual(complete.project?.recoveryDraft?.documents[0]?.content, {
      type: "text",
      text: "Earlier draft",
    });
  });

for (const duringArchive of [false, true])
  test(`a private backup preserves competing tab edits ${duringArchive ? "when they arrive during ZIP preparation" : "and identifies the incomplete download"}`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const id = testProjectId(`export-competing-drafts-${duringArchive}`);
    assert.equal(
      await saveAuthoredGame(id, {
        title: "Two editors",
        files,
        words: [],
        workspace: writeProjectWorkspace({ notes: "Saved" }),
      }),
      true,
    );
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    const body = await loadAuthoredGameWithHistoryLifetime(id);
    assert.ok(body);
    const image = projectDocumentId(
      storedWorkspaceDocuments(body.data, inspectEditableProject(body.data)),
      sha256Hex,
    );
    cleanup.later(() => removeProjectWithProgress(target, []));
    const options = {
      place: initialPlace,
      read: noParts,
      projectId: id,
      lifetime: target.bodyEpoch,
      currentImage: () => image,
    };
    const first = openProjectDrafts(options);
    const second = openProjectDrafts(options);
    t.after(() => {
      first.dispose();
      second.dispose();
    });
    await Promise.all([first.ready, second.ready]);
    first.stage([{ key: "notes", content: "First tab" }]);
    await first.flush();
    const lib = library(fakeEngine());
    const meta = getCachedGameMeta(id)!;
    let journal: string | undefined;
    let raw: string | null = null;
    const compete = async () => {
      second.stage([{ key: "notes", content: "Second tab" }]);
      await assert.rejects(second.flush(), /another tab/);
      journal =
        Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).find(
          (key) => key?.startsWith(`monotio_agi.part-drafts/${id}/`),
        ) ?? undefined;
      assert.ok(journal);
      raw = localStorage.getItem(journal);
      assert.ok(raw?.includes("Second tab"));
    };
    if (duringArchive) {
      const writer = holdArchiveWriter();
      const exporting = lib.onExportLibraryGame(meta, "project");
      try {
        await writer.held();
        await compete();
      } finally {
        writer.release();
      }
      await exporting;
    } else {
      await compete();
      await lib.onExportLibraryGame(meta, "project");
    }
    assert.ok(journal);
    const archive = await readGameZip(await downloads[0]!.bytes());
    assert.match(archive.backupWarning ?? "", /incomplete/i);
    assert.match(lib.exportRefusal.value, /another tab/i);
    assert.equal(archive.project?.recoveryDraft, undefined);
    assert.equal(localStorage.getItem(journal), raw);
    assert.deepEqual(first.changes(), [{ key: "notes", content: "First tab" }]);
    assert.deepEqual(second.changes(), [{ key: "notes", content: "Second tab" }]);
  });

test("a stored download refuses when the body is recreated while it prepares", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("export-recreated");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Recreated game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  const running = lib.onExportLibraryGame(meta, "project");
  // Delete and recreate the same id with identical bytes while the export's
  // atomic body+lifetime read is still parked: the recreated body owns a new
  // epoch, and the in-flight download may never ship the removed body's
  // archive as if nothing moved.
  await removeProjectWithProgress(target, []);
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Recreated game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const recreated = await bindSavedProgressTarget(id);
  assert.ok(recreated !== null && recreated.locator !== target.locator);
  cleanup.later(() => removeProjectWithProgress(recreated, []));
  await running;
  assert.equal(downloads.length, 0, "no archive ships for a body that no longer exists");
  assert.equal(lib.exportRefusal.value, "Download failed: The saved project was removed.");
});

test("a stored download starts again when its game changes meanwhile, and holds only the new version", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const other = gameContainer('display(5, 2, "Different bytes"); return;').files;
  assert.notEqual(await gameRevision(other), await gameRevision(files));
  const id = testProjectId("export-edited");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Edited game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  const running = lib.onExportLibraryGame(meta, "project");
  // The same body epoch holds, but the playable bytes changed under it: an
  // archive assembled from the earlier read is not this body anymore.
  assert.equal(await updateAuthoredGameFiles(id, other), true);
  await running;
  assert.equal(downloads.length, 1);
  assert.equal(lib.exportRefusal.value, "");
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(await gameRevision(opened.files), await gameRevision(other));
});

test("a removed stored body refuses the private download instead of exporting a standIn", async (t) => {
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("export-removed");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Removed game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);
  await removeProjectWithProgress(target, []);

  const lib = library(fakeEngine());
  const errorsAtCompletion: string[] = [];
  const stop = watch(
    lib.exportBusy,
    (busy) => {
      if (!busy) errorsAtCompletion.push(lib.libraryActionError.value);
    },
    { flush: "sync" },
  );
  t.after(stop);
  await lib.onExportLibraryGame(meta, "project");
  assert.equal(downloads.length, 0);
  assert.match(lib.exportRefusal.value, /Download failed/);
  assert.deepEqual(errorsAtCompletion, [lib.exportRefusal.value]);
});

test("a stored public export stays a playable game archive — no private entries", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { container, files } = gameContainer();
  const { autosaveImage } = playOnce(container);
  const id = testProjectId("export-public");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Public game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  assert.ok(writeAutosave(localStorage, target, autosaveFor(target, 3, autosaveImage)));
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  await lib.onExportLibraryGame(meta, "game");
  assert.equal(lib.exportRefusal.value, "");
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0]!.name, "Public game-game.zip");
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(opened.title, "Public game");
  assert.equal(opened.project, undefined);
  assert.equal(opened.progress, undefined, "a public archive never carries saves");
  assert.equal(opened.map, undefined);
  assert.equal(opened.history, undefined);
  assert.deepEqual(opened.files["WORDS.TOK"], files["WORDS.TOK"]);
});

test("a source files download names the LOGIC it has no text for", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const id = testProjectId("export-source");
  const files = Object.fromEntries(createStarterProject("starter").files());
  // LOGIC 7 is listed at an address past the end of its volume.
  files["LOGDIR"]!.set([0x0f, 0xff, 0xf0], 7 * 3);
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Open game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  await lib.onExportLibraryGame(meta, "source");
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0]!.name, "Open game-source.zip");
  const entries = await readZipEntries(await downloads[0]!.bytes());
  assert.ok(entries.has("SRC/LOGIC1.TXT"));
  assert.match(lib.exportRefusal.value, /No text could be made for LOGIC 7\./);
});

test("selection moving during a held download never redirects it to another body", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const idA = testProjectId("export-card-a");
  const idB = testProjectId("export-card-b");
  assert.equal(
    await saveAuthoredGame(idA, {
      title: "Game A",
      provider: "stub",
      model: "offline-stub",
      files: gameContainer("load.pic(v0); draw.pic(v0); show.pic(); return;").files,
      words: [],
    }),
    true,
  );
  assert.equal(
    await saveAuthoredGame(idB, {
      title: "Game B",
      provider: "stub",
      model: "offline-stub",
      files: gameContainer('display(5, 1, "other"); return;').files,
      words: [],
    }),
    true,
  );
  const targetA = await bindSavedProgressTarget(idA);
  const targetB = await bindSavedProgressTarget(idB);
  assert.ok(targetA !== null && targetB !== null);
  cleanup.later(async () => {
    await removeProjectWithProgress(targetA, []);
    await removeProjectWithProgress(targetB, []);
  });
  const metaA = getCachedGameMeta(idA);
  assert.ok(metaA !== null);

  const lib = library(fakeEngine());
  const running = lib.onExportLibraryGame(metaA, "project");
  // The shelf moves to another card while the export's body read is parked.
  lib.selectedProjectId.value = idB;
  await running;
  assert.equal(lib.exportRefusal.value, "");
  assert.equal(downloads.length, 1);
  assert.equal(
    downloads[0]!.name,
    "Game A-project.zip",
    "the archive is still card A's — selection is not the download's owner",
  );
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(opened.title, "Game A");
});

test("a second download while one is in flight refuses rather than doubling the export", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("export-busy");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Busy game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  await Promise.all([
    lib.onExportLibraryGame(meta, "project"),
    lib.onExportLibraryGame(meta, "project"),
  ]);
  assert.equal(downloads.length, 1, "the overlapping call produced no second archive");
  assert.equal(lib.libraryActionError.value, "", "the completed download clears the busy refusal");
  assert.equal(lib.exportRefusal.value, "");
});

test("a stored download refuses when the body is recreated during ZIP entry collection", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("export-late-recreate");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Late recreate",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  const meta = getCachedGameMeta(id);
  assert.ok(meta !== null);

  const lib = library(fakeEngine());
  const held = holdArchiveWriter();
  const running = lib.onExportLibraryGame(meta, "project");
  await held.held();
  // The owner is replaced at the deepest real await the download crosses —
  // inside the ZIP writer itself, after every sidecar was already captured.
  // Admission has to hold here, not before the work began.
  await removeProjectWithProgress(target, []);
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Late recreate",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const recreated = await bindSavedProgressTarget(id);
  assert.ok(recreated !== null && recreated.locator !== target.locator);
  cleanup.later(() => removeProjectWithProgress(recreated, []));
  held.release();
  await running;
  assert.equal(downloads.length, 0, "an archive for a replaced body never reaches the click");
  assert.equal(lib.exportRefusal.value, "Download failed: The saved project was removed.");
});

test("an installed game's download carries only its own locator's records and its real progress entry", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { container, files } = gameContainer();
  const { slot, autosaveImage } = playOnce(container);
  const revision = computeResourceRevision(files);
  const targetA = installedProgressTarget({ folder: "games/live-a" }, revision);
  const targetB = installedProgressTarget({ folder: "games/live-b" }, revision);
  assert.ok(targetA !== null && targetB !== null && targetA.locator !== targetB.locator);

  // A saved project colliding on the installed game's logical id: records
  // under its locator and the released bare-id spelling are never A's.
  const savedId = targetA.identity.project;
  assert.equal(
    await saveAuthoredGame(savedId, {
      title: "Same-id saved project",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const savedTarget = await bindSavedProgressTarget(savedId);
  assert.ok(savedTarget !== null);
  cleanup.later(() => removeProjectWithProgress(savedTarget, []));

  // An installed tape writes under its locator's own lifetime receipt — the
  // epoch a real boot captured beside the binding.
  const aEpoch = crypto.randomUUID();
  records.set(`lifetime/${targetA.locator}`, {
    projectId: targetA.locator,
    epoch: aEpoch,
    deleted: false,
  });
  assert.ok(writeAutosave(localStorage, targetA, autosaveFor(targetA, 7, autosaveImage)));
  assert.equal(writeGameSave(localStorage, targetA.locator, 2, slot), true);
  assert.equal(writeMapSidecar(localStorage, targetA.locator, mapWith("A map")), true);
  assert.equal(await importGameHistory(targetA, importedTape(targetA), aEpoch), true);

  assert.equal(writeGameSave(localStorage, targetB.locator, 5, slot), true);
  assert.equal(writeGameSave(localStorage, savedTarget.locator, 9, slot), true);
  assert.equal(writeGameSave(localStorage, savedId, 4, slot), true);
  assert.equal(writeMapSidecar(localStorage, savedId, mapWith("not A")), true);
  assert.ok(writeAutosave(localStorage, savedTarget, autosaveFor(savedTarget, 99, autosaveImage)));

  const { engine } = liveEngine({
    files,
    image: autosaveImage,
    target: targetA,
    installed: { folder: "games/live-a" },
    title: "Installed A",
    cycle: 12,
    room: 5,
  });
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(lib.exportRefusal.value, "");
  assert.equal(downloads.length, 1);

  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(opened.progress?.saves["2"] === undefined, false, "A's own slot ships");
  assert.equal(opened.progress?.saves["5"], undefined);
  assert.equal(opened.progress?.saves["9"], undefined);
  assert.equal(opened.progress?.saves["4"], undefined);
  // The direct worker checkpoint survives — its identity is the target's
  // logical project, never a colon locator written where a project id goes.
  const checkpoint = opened.progress?.autosave;
  assert.ok(checkpoint !== null && checkpoint !== undefined);
  assert.equal(checkpoint.room, 5);
  assert.equal(checkpoint.game.installed, true);
  assert.equal(checkpoint.game.identity.project, savedId);
  assert.equal(checkpoint.game.identity.project.includes(":"), false);
  assert.equal(checkpoint.game.identity.revision, revision);
  assert.equal(opened.map?.notes["7"], "A map");
  assert.equal(opened.history?.recording.segments.map((s) => s.id).join(","), "imp.s1");
  assert.equal(
    computeResourceRevision(opened.files),
    revision,
    "the archive's full native revision is the offered bytes' own",
  );
});

test("Studio's private download carries edits held only in its owning editor and reports the failed browser write", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("live-memory-draft");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Live draft",
      files,
      words: [],
      workspace: writeProjectWorkspace({ notes: "Saved" }),
    }),
    true,
  );
  const stored = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(stored?.lifetime);
  const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
  assert.ok(target);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const { engine, game } = liveEngine({
    files,
    image: checkpointImage(files),
    target,
    projectId: id,
    generation: stored.data.generation ?? 0,
  });
  const session = openProjectSession({
    data: stored.data,
    lifetime: stored.lifetime,
    admission: {
      runToken: "live-memory-draft",
      admit: async () => assert.fail("Downloading must never apply a draft"),
    },
  });
  t.after(() => session.dispose());
  const lifecycle = useGameLifecycle({
    state: engine.state,
    authoring: {
      getSession: () => null,
      assembleExportData: (data: object) => data,
    },
    getDraftSession: () => session,
    flushProject: async (includeDrafts: boolean) => {
      if (includeDrafts) await session.drafts().flush();
      await session.flush();
    },
    link: { query: async () => files },
  } as unknown as GameLifecycleOptions);
  lifecycle.setBootedGame(game.booted as BootedGame);
  engine.exportCurrentGame = lifecycle.exportCurrentGame;
  const drafts = session.drafts();
  await drafts.ready;
  const setRecord = records.set.bind(records);
  const quota = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${id}/notes`) throw new Error("Draft storage full");
    return setRecord(key, value);
  });
  const set = localStorage.setItem.bind(localStorage);
  const full = t.mock.method(localStorage, "setItem", (key: string, value: string) => {
    if (key.startsWith(`monotio_agi.part-drafts/${id}/`)) throw new Error("Journal storage full");
    set(key, value);
  });
  drafts.stage([{ key: "notes", content: "Typed while storage was full" }]);
  full.mock.restore();
  await assert.rejects(drafts.flush(), /Draft storage full/);
  assert.equal(records.has(`part-drafts/${id}/notes`), false);
  assert.equal(
    localStorage.key(localStorage.length - 1)?.startsWith("monotio_agi.part-drafts/"),
    false,
  );
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 1, lib.exportRefusal.value);
  const archive = await readGameZip(await downloads[0]!.bytes());
  assert.deepEqual(
    archive.project?.workspace?.documents.find(({ key }) => key === "notes")?.content,
    {
      type: "text",
      text: "Saved",
    },
  );
  assert.deepEqual(archive.project?.recoveryDraft?.documents, [
    { key: "notes", version: 1, content: { type: "text", text: "Typed while storage was full" } },
  ]);
  assert.equal(archive.backupWarning, undefined);
  assert.match(lib.exportRefusal.value, /Downloaded the game\. Browser storage did not save/);
  assert.equal(
    records.has(`part-drafts/${id}/notes`),
    false,
    "download leaves the draft in the editor",
  );

  quota.mock.restore();
  await drafts.flush();
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 2);
  assert.equal(lib.exportRefusal.value, "");
  const retried = await readGameZip(await downloads[1]!.bytes());
  assert.deepEqual(retried.project?.recoveryDraft, archive.project?.recoveryDraft);
});

for (const [kind, own] of [
  ["project", true],
  ["source", true],
  ["game", true],
  ["project", false],
] as const)
  test(`a ${kind} download holds the last update whole when ${own ? "it waits for a restart" : "another tab saved it unheard"}`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files: running } = gameContainer();
    const { files: updated } = gameContainer(
      "load.pic(v0); draw.pic(v0); show.pic(); accept.input(); if (isset(f200)) { new.room(7); } return;",
    );
    const id = testProjectId(`live-waiting-${kind}-${own}`);
    const save = (files: Record<string, Uint8Array>, notes: string) =>
      saveAuthoredGame(id, {
        title: "Lantern",
        files,
        words: [],
        workspace: writeProjectWorkspace({ notes }),
      });
    assert.equal(await save(running, "First"), true);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    cleanup.later(() => removeProjectWithProgress(target, []));
    // The position belongs to the running version.
    writeAutosave(localStorage, target, autosaveFor(target, 3, checkpointImage(running)));
    const { engine, game } = liveEngine({
      files: running,
      image: checkpointImage(running),
      target,
      projectId: id,
      bootProfile: "2.917",
    });
    // What the running version played last is not stored yet, or cannot be handed over.
    const recoverHistory = engine.recoverHistory;
    engine.recoverHistory = async () => {
      if (!own) throw new Error("The game has not answered.");
      const batch = { segment: "s1", batch: 1, seqStart: 0, seqEnd: 0 };
      return {
        ...(await recoverHistory()),
        batches: [{ ...batch, events: [], marks: [], sync: [] }],
      };
    };
    assert.equal(await save(updated, "Second"), true);
    const stored = (await loadAuthoredGameWithHistoryLifetime(id))!.data;
    if (own) (game.booted as BootedGame).authoredGame = stored;
    const lifecycle = useGameLifecycle({
      state: engine.state,
      authoring: {
        getSession: () => null,
        assembleExportData: (
          data: object,
          _game: BootedGame,
          _session: null,
          files: Record<string, Uint8Array>,
        ) => ({ ...data, files }),
      },
      link: { query: async () => running },
    } as unknown as GameLifecycleOptions);
    lifecycle.setBootedGame(game.booted as BootedGame);
    engine.exportCurrentGame = lifecycle.exportCurrentGame;
    if (own) {
      // The Download dialog names the unbuilt rooms of the version it downloads.
      const exits = await lifecycle.inspectUnbuiltExits();
      assert.deepEqual(
        exits.map(({ to }) => to),
        [7],
      );
    }

    const lib = library(engine);
    await lib.onExportAgiZip(true, kind);
    assert.equal(downloads.length, 1, lib.exportRefusal.value);
    const archive = await readGameZip(await downloads[0]!.bytes());
    assert.equal(archive.backupWarning, undefined);
    assert.equal(computeResourceRevision(archive.files), computeResourceRevision(updated));
    assert.equal(archive.profile, undefined, "the running game's interpreter stays out");
    if (kind !== "project") return assert.equal(lib.exportRefusal.value, "");
    assert.deepEqual(archive.project?.workspace?.documents, stored.workspace?.documents);
    assert.equal(archive.progress?.autosave ?? null, null);
    assert.equal(
      lib.exportRefusal.value,
      "Downloaded the game. Your play position is from before the last update, so this ZIP leaves it out.",
    );
  });

for (const [kind, reads, says] of [
  [
    "project",
    "once",
    "Downloaded the game. Browser storage could not read this game, so its History may be missing from this ZIP. Keep this tab open and try downloading again.",
  ],
  [
    "game",
    "never",
    "Download failed: Browser storage could not read this game. Reload the page and try again.",
  ],
] as const)
  test(`a live ${kind} download says so when the browser cannot read the saved game`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const id = testProjectId(`live-unread-${kind}`);
    assert.equal(await saveAuthoredGame(id, { title: "Lantern", files, words: [] }), true);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target);
    cleanup.later(() => removeProjectWithProgress(target, []));
    const { engine, game } = liveEngine({ files, image: checkpointImage(files), target });
    // Play opens a game without its History.
    const opened = await loadAuthoredGameWithHistoryLifetime(id, false);
    (game.booted as BootedGame).authoredGame = opened!.data;
    const lifecycle = useGameLifecycle({
      state: engine.state,
      authoring: { getSession: () => null, assembleExportData: (data: object) => data },
      link: { query: async () => files },
    } as unknown as GameLifecycleOptions);
    lifecycle.setBootedGame(game.booted as BootedGame);
    engine.exportCurrentGame = lifecycle.exportCurrentGame;
    const lib = library(engine);
    await waitUntil(() => lib.savedProgress(id).status === "ready", "the card never read its game");
    const get = records.get.bind(records);
    let refused = false;
    const refuse = t.mock.method(records, "get", (key: IDBValidKey) => {
      if (refused && reads === "once") return get(key);
      refused = true;
      throw new DOMException("Internal error.", "UnknownError");
    });
    await lib.onExportAgiZip(true, kind);
    refuse.mock.restore();
    assert.equal(downloads.length, reads === "once" ? 1 : 0);
    assert.equal(lib.exportRefusal.value, says);
  });

test("a live download won't use a replacement runtime's sidecars after collecting game files", async (t) => {
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const { engine, game } = liveEngine({
    files,
    image: checkpointImage(files),
    target: undefined,
  });
  const exportFiles = engine.exportCurrentGame;
  engine.exportCurrentGame = async () => {
    const result = await exportFiles(true);
    game.booted = { ...game.booted, title: "Replacement", removed: true };
    return result;
  };
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 0);
  assert.match(lib.exportRefusal.value, /The game closed before its download was ready/);
});

for (const [what, now] of [
  ["restarts", { title: "Restarted" }],
  ["closes", null],
] as const)
  test(`a live download ${now ? "starts again" : "says so"} when its game ${what} during ZIP entry collection`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const image = checkpointImage(files);
    const id = testProjectId("live-move");
    assert.equal(
      await saveAuthoredGame(id, {
        title: "Live saved",
        provider: "stub",
        model: "offline-stub",
        files,
        words: [],
      }),
      true,
    );
    const stored = await loadAuthoredGameWithHistoryLifetime(id);
    assert.ok(stored !== null && stored.lifetime !== null);
    const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
    assert.ok(target !== null);
    cleanup.later(() => removeProjectWithProgress(target, []));

    const { engine, game } = liveEngine({
      files,
      image,
      target,
      projectId: id,
      generation: stored.data.generation ?? 0,
    });
    const moved = game.booted;
    const lib = library(engine);
    const held = holdArchiveWriter();
    const running = lib.onExportAgiZip(true, "project");
    await held.held();
    // The same binding fields on a fresh object is still a different runtime —
    // DTO equality never substitutes for the booted reference.
    game.booted = now && { ...(moved as object), ...now };
    held.release();
    await running;
    if (now) {
      assert.equal(downloads.length, 1);
      assert.equal(lib.exportRefusal.value, "");
      assert.equal((await readGameZip(await downloads[0]!.bytes())).title, now.title);
    } else {
      assert.equal(downloads.length, 0);
      assert.equal(
        lib.exportRefusal.value,
        "Download failed: The game closed before its download was ready. Open it, then download again.",
      );
    }
  });

test("a download of a game that never stops changing says so after three tries", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const id = testProjectId("live-restless");
  assert.equal(await saveAuthoredGame(id, { title: "Restless", files, words: [] }), true);
  const target = await bindSavedProgressTarget(id);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const { engine, game } = liveEngine({ files, image: checkpointImage(files), target });
  const exportFiles = engine.exportCurrentGame;
  let tries = 0;
  engine.exportCurrentGame = async (...args) => {
    const result = await exportFiles(...args);
    tries++;
    game.booted = { ...game.booted };
    return result;
  };
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(tries, 3);
  assert.equal(downloads.length, 0);
  assert.equal(
    lib.exportRefusal.value,
    "Download failed: The game kept changing. Wait until its changes are saved, then download again.",
  );
  assert.equal(lib.exportBusy.value, false);
});

test("a live download refuses when the worker answers for another binding", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const image = checkpointImage(files);
  const id = testProjectId("live-binding");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Live saved",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const stored = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(stored !== null && stored.lifetime !== null);
  const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));
  const other = projectProgressTarget(
    id,
    computeResourceRevision(files),
    "22222222-3333-4444-8555-666666666666",
  );
  assert.ok(other !== null && other !== target);

  const { engine } = liveEngine({ files, image, target, projectId: id, exportTarget: other });
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 0, "a rebound export offer is not this runtime's");
  assert.notEqual(lib.exportRefusal.value, "");
});

test("a live download survives a storage wall with its worker progress entry and a truthful report", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const image = checkpointImage(files);
  const id = testProjectId("live-quota");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Live saved",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const stored = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(stored !== null && stored.lifetime !== null);
  const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));

  const { engine } = liveEngine({
    files,
    image,
    target,
    projectId: id,
    generation: stored.data.generation ?? 0,
    flush: () => Promise.resolve(false),
    room: 5,
  });
  const lib = library(engine);
  // localStorage reads throw mid-export — the quota wall the root review's
  // checkpoint contract exists for.
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() {
        throw new DOMException("quota", "QuotaExceededError");
      },
      setItem() {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem() {},
      clear() {},
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
  });
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 1, "the direct progress entry carries the download anyway");
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(opened.progress?.autosave?.room, 5, "the worker progress entry is the autosave");
  assert.equal(opened.progress?.autosave?.game.identity.project, id);
  assert.equal(opened.backupWarning === undefined, false, "the report says it is incomplete");
  assert.match(
    lib.exportRefusal.value,
    /could not be read/,
    "the limitation names what storage could not hand over",
  );
});

test("a Project file follows your own copy while its saves stay with the original", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { container, files } = gameContainer();
  const { slot, autosaveImage } = playOnce(container);
  const store = async (id: ReturnType<typeof testProjectId>, saves: number) => {
    const saved = { title: "Game", provider: "stub", model: "offline-stub", files, words: [] };
    for (let save = 0; save < saves; save++) assert.equal(await saveAuthoredGame(id, saved), true);
    const target = await bindSavedProgressTarget(id);
    assert.ok(target !== null);
    cleanup.later(() => removeProjectWithProgress(target, []));
    return target;
  };
  const original = await store(testProjectId("the-original"), 1);
  // Recorded tests made the copy and were saved with it, and nothing in the game changed.
  const copy = await store(testProjectId("the-copy"), 3);
  assert.equal(writeGameSave(localStorage, original.locator, 2, slot), true);
  assert.equal(writeMapSidecar(localStorage, original.locator, mapWith("before the copy")), true);
  assert.equal(writeMapSidecar(localStorage, copy.locator, mapWith("on the copy")), true);

  const download = async (target: ProgressTarget | undefined, lifetime: string | null) => {
    const { engine, game } = liveEngine({
      files,
      image: autosaveImage,
      target,
      projectId: copy.project,
      generation: 3,
    });
    Object.assign(game.booted!, {
      historyLifetime: copy.bodyEpoch,
      retainedProgressTarget: { target: target ?? null, lifetime },
    });
    const lib = library(engine);
    await lib.onExportAgiZip(true, "project");
    return { said: lib.exportRefusal.value, file: await downloads.at(-1)!.bytes() };
  };
  const running = await download(original, original.bodyEpoch);
  assert.equal(running.said, "");
  const opened = await readGameZip(running.file);
  assert.equal(opened.map?.notes["7"], "on the copy");
  assert.ok(opened.progress?.saves["2"], "the saves of the game that runs");

  // Another tab removes the original: its saves go with it, and the copy stays whole.
  const alone = await download(undefined, null);
  assert.match(alone.said, /were removed with the original game/);
  const rest = await readGameZip(alone.file);
  assert.equal(rest.map?.notes["7"], "on the copy");
  assert.deepEqual(rest.progress?.saves ?? {}, {});

  // A browser that cannot read its storage still hands over the game.
  const unreadable = t.mock.method(records, "get", () => {
    throw new DOMException("Injected read failure", "UnknownError");
  });
  const unread = await download(undefined, null);
  unreadable.mock.restore();
  assert.equal(downloads.length, 3, unread.said);
  assert.equal((await readGameZip(unread.file)).map?.notes["7"], "on the copy");
});

test("an unbound live export ships the in-memory game and says what it could not carry", async (t) => {
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer();
  const image = checkpointImage(files);
  const id = testProjectId("live-unbound");
  // No stored body, no binding: the removed-body game still owns its bytes,
  // its running checkpoint and its recovery — and nothing persistent.
  const { engine } = liveEngine({
    files,
    image,
    target: undefined,
    projectId: id,
    title: "Unbound game",
    room: 8,
  });
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 1);
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.deepEqual(opened.files["VOL.0"], files["VOL.0"]);
  assert.equal(opened.progress?.autosave?.room, 8, "the running progress entry still ships");
  assert.equal(opened.progress?.autosave?.game.installed, false);
  assert.equal(opened.progress?.autosave?.game.identity.project, id);
  assert.deepEqual(opened.progress?.saves, {}, "no stored slots exist to carry");
  assert.equal(opened.map, undefined);
  assert.equal(opened.history, undefined);
  assert.equal(opened.backupWarning === undefined, false, "the report says it is incomplete");
  assert.match(
    lib.exportRefusal.value,
    /leaves out saved play positions, the map and play history/,
    "the limitation names the omitted persistent components",
  );
});

test("a live progress entry matches the authored vocabulary, not the container's WORDS.TOK", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files: containerFiles } = gameContainer();
  // The runtime booted the container's empty WORDS.TOK; the authored export
  // overlays the vocabulary the agent actually wrote — the same worker
  // split historySnapshot records.
  const authoredWordsTok = buildWordsTok([{ word: "look", id: 2 }]);
  const files = { ...containerFiles, "WORDS.TOK": authoredWordsTok };
  const image = checkpointImage(files);
  const id = testProjectId("live-words");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Live saved",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [["look", 2]],
    }),
    true,
  );
  const stored = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(stored !== null && stored.lifetime !== null);
  const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));

  const { engine } = liveEngine({
    files,
    image,
    target,
    projectId: id,
    words: [["look", 2]],
    generation: stored.data.generation ?? 0,
    bootFiles: containerFiles,
    bootDictionary: [["look", 2]],
    room: 6,
  });
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(lib.exportRefusal.value, "");
  assert.equal(downloads.length, 1);
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(
    opened.progress?.autosave?.room,
    6,
    "the progress entry restores under the authored WORDS.TOK basis",
  );
});

test("a live progress entry is omitted with a named cause when the runtime booted other bytes", async (t) => {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const { files } = gameContainer(
    "load.pic(v0); draw.pic(v0); show.pic(); accept.input(); return;",
  );
  // The running engine booted different container bytes than the export
  // offers — the image is real, the basis is not.
  const image = checkpointImage(files);
  const other = gameContainer();
  const bootFiles = { ...other.files, "VOL.0": Uint8Array.of(0x01) };
  assert.notEqual(computeResourceRevision(bootFiles), computeResourceRevision(files));
  const id = testProjectId("live-mismatch");
  assert.equal(
    await saveAuthoredGame(id, {
      title: "Live saved",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  const stored = await loadAuthoredGameWithHistoryLifetime(id);
  assert.ok(stored !== null && stored.lifetime !== null);
  const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime);
  assert.ok(target !== null);
  cleanup.later(() => removeProjectWithProgress(target, []));

  const { engine } = liveEngine({
    files,
    image,
    target,
    projectId: id,
    bootFiles,
    room: 3,
    generation: stored.data.generation ?? 0,
  });
  const lib = library(engine);
  await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 1, "the game archive still ships");
  const opened = await readGameZip(await downloads[0]!.bytes());
  assert.equal(
    opened.progress?.autosave,
    undefined,
    "a progress entry that cannot restore under the export is not relabelled into it",
  );
  assert.match(lib.exportRefusal.value, /play position could not be matched/);
});

for (const change of ["native revision", "interpreter profile"] as const) {
  test(`an in-place live ${change} during ZIP preparation starts the download again`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const id = testProjectId(`live-in-place-${change.replaceAll(" ", "-")}`);
    assert.equal(
      await saveAuthoredGame(id, { title: "Captured live game", files, words: [] }),
      true,
    );
    const stored = await loadAuthoredGameWithHistoryLifetime(id);
    assert.ok(stored !== null && stored.lifetime !== null);
    const target = projectProgressTarget(id, computeResourceRevision(files), stored.lifetime)!;
    cleanup.later(() => removeProjectWithProgress(target, []));
    const { engine, game } = liveEngine({
      files,
      image: checkpointImage(files),
      target,
      projectId: id,
      generation: stored.data.generation ?? 0,
    });
    const captured = game.booted;
    const lib = library(engine);
    const held = holdArchiveWriter();
    t.after(held.release);
    const running = lib.onExportAgiZip(true, "project");
    await held.held();
    const next = gameContainer("load.pic(v0); draw.pic(v0); show.pic(); v1 = 7; return;");
    if (change === "native revision") {
      await updateBootedResources(captured as BootedGame, next.files);
    } else {
      engine.state.profile = "2.917";
    }
    assert.equal(game.booted, captured, "the same actual boot object remains installed");
    assert.equal(
      (captured as BootedGame).progressTarget,
      target,
      "the prior binding remains unchanged",
    );
    held.release();
    await running;
    assert.equal(downloads.length, 1, "an outdated live offer never reaches the anchor click");
    const opened = await readGameZip(await downloads[0]!.bytes());
    if (change === "native revision")
      assert.equal(await gameRevision(opened.files), await gameRevision(next.files));
    else assert.equal(opened.profile, "2.917");
  });
}

for (const project of [false, true]) {
  for (const field of ["profile", "parent"] as const) {
    test(`installed live ${field} survives ${project ? "Project" : "Game"} export and native ZIP read`, async (t) => {
      installLocalStorage(t);
      const { downloads } = installDownloads(t);
      const { files } = gameContainer("load.pic(v0); draw.pic(v0); show.pic(); v42 = 17; return;");
      const revision = computeResourceRevision(files);
      const target = installedProgressTarget({ folder: "installed-remix" }, revision)!;
      const parent = { project: testProjectId("declared-parent"), revision };
      const selected = new Engine(
        openContainer(new Map(Object.entries(files)), { profile: "2.917" }),
        HOST,
        undefined,
        { profile: "2.917" },
      );
      selected.tick();
      assert.equal(
        selected.vars[42],
        17,
        "the real selected-profile bytecode reached its progress entry",
      );
      const selectedImage = selected.autosaveImage();
      assert.ok(selectedImage);
      const { engine } = liveEngine({
        files,
        image: bytesToB64(selectedImage),
        target,
        installed: { folder: "installed-remix" },
        parent,
        bootProfile: "2.917",
      });
      engine.state.profile = "2.917";
      const lib = library(engine);
      await lib.onExportAgiZip(true, project ? "project" : "game");
      assert.equal(downloads.length, 1);
      const opened = await readGameZip(await downloads[0]!.bytes());
      if (field === "profile") assert.equal(opened.profile, "2.917");
      else assert.deepEqual(opened.metadata?.parent, parent);
      assert.equal(computeResourceRevision(opened.files), revision);
      if (project) {
        assert.ok(
          opened.progress?.autosave,
          "the selected-profile progress entry survives native import",
        );
        const restored = new Engine(
          openContainer(new Map(Object.entries(opened.files)), { profile: opened.profile! }),
          HOST,
          undefined,
          { profile: opened.profile! },
        );
        assert.equal(restored.vars[42], 0);
        restored.restoreImage(
          Uint8Array.from(atob(opened.progress.autosave.image), (character) =>
            character.charCodeAt(0),
          ),
        );
        assert.equal(
          restored.vars[42],
          17,
          "a real Engine restores the exported state under the archive's declared profile",
        );
      }
    });
  }
}

for (const scenario of ["removed stored owner", "blocked stored owner"] as const) {
  test(`a live ${scenario} still exports playable resources and its direct progress entry`, async (t) => {
    const cleanup = cleanupAfter(t);
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const { files } = gameContainer();
    const id = testProjectId(scenario.replaceAll(" ", "-"));
    let target: ProjectProgressTarget | undefined;
    {
      assert.equal(await saveAuthoredGame(id, { title: scenario, files, words: [] }), true);
      target = (await bindSavedProgressTarget(id))!;
      assert.ok(target);
      cleanup.later(async () => {
        const remaining = await bindSavedProgressTarget(id);
        if (remaining !== null) await removeProjectWithProgress(remaining, []);
      });
    }
    const { engine, game } = liveEngine({
      files,
      image: checkpointImage(files),
      target,
      projectId: id,
    });
    if (scenario === "removed stored owner") {
      assert.equal(markRemoved(game.booted as BootedGame), true);
      assert.equal((game.booted as BootedGame).progressTarget, target);
      await removeProjectWithProgress(target!, []);
    }
    const lib = library(engine);
    const get = records.get;
    if (scenario === "blocked stored owner")
      records.get = () => {
        throw new Error("Injected database denial");
      };
    try {
      await lib.onExportAgiZip(true, "project");
    } finally {
      records.get = get;
    }
    assert.equal(downloads.length, 1, `playable download; refusal=${lib.exportRefusal.value}`);
    const opened = await readGameZip(await downloads[0]!.bytes());
    assert.equal(computeResourceRevision(opened.files), computeResourceRevision(files));
    assert.ok(opened.progress?.autosave);
    assert.deepEqual(opened.progress.saves, {});
    assert.equal(opened.map, undefined);
    assert.equal(opened.history, undefined);
    assert.ok(opened.backupWarning);
    if (scenario === "removed stored owner")
      assert.match(
        lib.exportRefusal.value,
        /Saved play positions, the map and saved play history were removed with the project\./,
      );
  });
}

for (const route of ["Resume here", "Undo rewind"] as const) {
  test(`a project checkpoint export and reimport keep ${route} on 1.2.6`, async (t) => {
    installLocalStorage(t);
    const { downloads } = installDownloads(t);
    const live = releasedRestartHarness(t);
    if (route === "Resume here") takeReleasedRestart(live);
    else restoreReleasedRestart(live);
    // Project downloads include the authored dictionary overlay, even when empty.
    const files = { ...live.files, "WORDS.TOK": buildWordsTok([]) };
    const target = installedProgressTarget(
      { folder: "games/released-restart" },
      computeResourceRevision(files),
    );
    assert.ok(target !== null);
    live.send({ type: "historyRecover", id: 3 });
    const recovery = live.control.findLast((message) => message.type === "historyRecovery");
    assert.ok(recovery?.type === "historyRecovery" && recovery.boot?.image);
    const { engine } = liveEngine({
      files,
      image: recovery.boot.image,
      target,
      installed: { folder: "games/released-restart" },
      bootProfile: "2.936",
    });
    // The library's real checkpoint writer consumes the actual resumed worker reply.
    engine.recoverHistory = async () => recovery;
    const lib = library(engine);
    await lib.onExportAgiZip(true, "project");
    assert.equal(downloads.length, 1);
    const opened = await readGameZip(await downloads[0]!.bytes());
    const checkpoint = opened.progress?.autosave;
    assert.ok(checkpoint, "the project archive carries its live checkpoint");
    const reopened = releasedRestartHarness(t, {
      files: opened.files,
      ...(opened.profile ? { profile: opened.profile } : {}),
      restoreImage: checkpoint.image,
      ...(checkpoint.menus ? { restoreMenus: checkpoint.menus } : {}),
      ...(checkpoint.rng ? { restoreRng: checkpoint.rng } : {}),
    });
    assert.ok(reopened.control.some((message) => message.type === "restored" && message.ok));
    for (const run of [live, reopened]) {
      run.send({ type: "key", code: 0x3b00 });
      run.tick(150);
      run.send({ type: "pause", paused: true });
    }
    const status = (run: typeof live) =>
      decodeSave(run.ctx.run.engine!.serialize(), PROFILES["2.936"]).statusEnabled;
    assert.equal(status(live), status(reopened), "the imported checkpoint keeps the restart rules");
    for (const run of [live, reopened]) {
      assert.equal(status(run), 1, "the status line survives restart under 1.2.6");
      assert.equal(run.ctx.run.engine!.replayBehavior, "1.2.6");
      assert.equal(collectSegments(run.control).at(-1)!.boot.replayBehavior, "1.2.6");
    }
  });
}

async function downloadWorker(t: TestContext, live: WorkerHarness, name: string, stored?: string) {
  const cleanup = cleanupAfter(t);
  installLocalStorage(t);
  const { downloads } = installDownloads(t);
  const files = Object.fromEntries(live.ctx.run.engine!.containerFiles);
  const id = testProjectId(name);
  const emergency = name === "first-save";
  if (!emergency) assert.ok(await saveAuthoredGame(id, { title: name, files, words: [] }));
  const target = emergency ? undefined : (await bindSavedProgressTarget(id))!;
  if (target) {
    cleanup.later(() => removeProjectWithProgress(target, []));
    if (stored) {
      const record = autosaveFor(target, 0, stored);
      if (name === "new-writer") {
        const first = claimProgressWriter(localStorage, target, "first");
        onWorkerMessage(live.ctx, {
          type: "playOwner",
          active: true,
          generation: first.generation,
        });
        record.writerGeneration = claimProgressWriter(localStorage, target, "second").generation;
      }
      assert.ok(writeAutosave(localStorage, target, record));
    }
  }
  const { engine, game } = liveEngine({
    files,
    target,
    projectId: id,
    image: "",
    generation: (await loadAuthoredGameWithHistoryLifetime(id))?.data.generation ?? 0,
  });
  if (name === "rejected-write" && target) {
    const save = live.presentation.findLast((m) => m.type === "autosave");
    assert.ok(save);
    const denied = {
      getItem: localStorage.getItem,
      setItem() {
        throw new DOMException("full", "QuotaExceededError");
      },
    };
    assert.equal(writeAutosave(denied, target, autosaveFor(target, 0, save.image)), null);
    engine.flushAutosave = async () => false;
  }
  if (emergency) markRemoved(game.booted as BootedGame);
  else
    for (const message of live.control)
      if (message.type === "historyBatch")
        onWorkerMessage(live.ctx, {
          type: "historyAck",
          epoch: message.epoch,
          batch: message.batch.batch,
        });
  engine.recoverHistory = async () => {
    onWorkerMessage(live.ctx, { type: "historyRecover", id: 20 });
    const recovery = live.control.findLast((m) => m.type === "historyRecovery");
    assert.ok(recovery);
    if (name === "mismatch" && recovery.boot) delete recovery.boot.files["VOL.0"];
    return recovery;
  };
  if (name === "stale") engine.state.staleTab = true;
  if (name.startsWith("ahead")) {
    const offer = engine.exportCurrentGame;
    engine.exportCurrentGame = async () => ({ ...(await offer(true)), savedAhead: true });
  }
  if (name === "timeout")
    engine.recoverHistory = () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const queries = createWorkerQueries();
      const waiting = queries.query<Awaited<ReturnType<EngineApi["recoverHistory"]>>>(
        () => ({ postMessage() {} }) as unknown as Worker,
        "historyRecover",
      );
      t.mock.timers.tick(5000);
      t.mock.timers.reset();
      return waiting;
    };
  const lib = library(engine);
  if (name === "home") await lib.onExportLibraryGame(getCachedGameMeta(id)!, "project");
  else await lib.onExportAgiZip(true, "project");
  assert.equal(downloads.length, 1, lib.exportRefusal.value);
  return {
    opened: await readGameZip(await downloads[0]!.bytes()),
    notice: lib.exportRefusal.value,
  };
}

test("Project file from Create after a failed first save keeps the running checkpoint", async (t) => {
  const { container, files } = gameContainer();
  const live = workerHarness(container);
  onWorkerMessage(live.ctx, { type: "boot", files, words: [], progressMode: "create" });
  live.ctx.fns.stopTimers();
  live.ctx.fns.tickEngine();
  live.ctx.run.engine!.vars[80] = 75;
  const { opened, notice } = await downloadWorker(t, live, "first-save");
  const checkpoint = opened.progress?.autosave;
  assert.ok(checkpoint);
  const restored = new Engine(openContainer(new Map(Object.entries(opened.files))), HOST);
  restored.restoreImage(Buffer.from(checkpoint.image, "base64"));
  assert.equal(restored.vars[80], 75);
  assert.match(notice, /leaves out the map/);
});

for (const change of ["arrival", "renumber"]) {
  test(`Project file restores paused Play after a room restart for ${change}`, async (t) => {
    const profile = "2.917";
    const make = (room: number, arrival: number) => {
      const { container } = gameContainer(
        `if(v0==0){set.menu("Game");set.menu.item("Go",c1);submit.menu();set.key(0,59,1);get(0);new.room(${room});}call.v(v0);return;`,
      );
      container.putFile("OBJECT", buildObjectFile([{ name: "key", startingRoom: 1 }]));
      container.putResource("picture", room, Uint8Array.of(255));
      container.putResource(
        "logic",
        room,
        assembleLogic(
          `if(isset(f5)){load.pic(v0);draw.pic(v0);show.pic();accept.input();v80=${arrival};random(1,99,v81);}if(controller(c1)){random(1,99,v82);}return;`,
          { dictionary: new Map() },
        ).payload,
      );
      container.putResource(
        "logic",
        2,
        assembleLogic("load.pic(v0);draw.pic(v0);show.pic();return;", { dictionary: new Map() })
          .payload,
      );
      container.putResource("picture", 2, Uint8Array.of(255));
      return container;
    };
    const first = make(1, 1);
    const live = workerHarness(first);
    const { ctx } = live;
    onWorkerMessage(ctx, {
      type: "boot",
      files: Object.fromEntries(first.files),
      words: [],
      profile,
      rngSeed: 123,
    });
    ctx.fns.stopTimers();
    ctx.fns.poll(true);
    onWorkerMessage(ctx, { type: "pause", paused: true });
    enterCreateRun(ctx);
    const room = change === "renumber" ? 3 : 1;
    if (room === 3) followRooms(ctx.run.progress, new Map([[1, 3]]), first);
    const next = make(room, 2);
    installProjectRestart(
      ctx,
      detachedEngine(ctx.run.engine!, next.files, PROFILES[profile], ctx.host),
    );
    ctx.fns.onPlayHere({ type: "playHere", id: 2, room: 2, x: 0, y: 0, launch: {} });
    assert.equal(ctx.run.engine!.vars[0], 2);
    const { opened } = await downloadWorker(t, live, change);
    assert.equal(ctx.run.engine!.vars[0], 2);
    assert.equal(returnToPlay(ctx).restartedRoom, room);
    const saved = opened.progress?.autosave;
    assert.ok(saved);
    assert.deepEqual(
      [opened.profile, saved.room, saved.cycle],
      [profile, room, ctx.run.cycle.cycleCount],
    );
    const again = workerHarness(next);
    onWorkerMessage(again.ctx, {
      type: "boot",
      files: opened.files,
      words: [],
      profile: opened.profile,
      restoreImage: saved.image,
      restoreMenus: saved.menus!,
      restoreRng: saved.rng!,
    });
    again.ctx.fns.stopTimers();
    assert.ok(again.control.some((m) => m.type === "restored" && m.ok));
    const state = (run: typeof ctx) => {
      const engine = run.run.engine!;
      return [
        engine.vars[0],
        engine.vars[80],
        engine.itemLocation(0),
        engine.readMenuState(),
        run.run.rng,
        engine.vars[81],
        engine.vars[82],
      ];
    };
    assert.deepEqual(state(ctx).slice(0, 3), [room, 2, 255]);
    assert.deepEqual(state(again.ctx), state(ctx));
    for (const run of [ctx, again.ctx]) {
      onWorkerMessage(run, { type: "pause", paused: false });
      onWorkerMessage(run, { type: "key", code: 0x3b00 });
      run.fns.poll(true);
    }
    assert.ok(ctx.run.engine!.vars[82]! > 0);
    assert.deepEqual(state(again.ctx), state(ctx));
  });
}

const storedNotice =
  "The ZIP has your last saved play position. Keep this tab open and download again to include the newest one.";
const outdatedNotice =
  "Your play position is from before the last update, so this ZIP leaves it out.";
const unmatchedNotice =
  "This play position could not be matched to the game. Keep this tab open and try downloading again.";
const historyNotice =
  "Recent play history could not be downloaded. Keep this tab open and try downloading again.";

// v80 distinguishes the stored place (10), Play (72) and the visit (99).
for (const [name, mode, storage, expected, note] of [
  ["cold-create", "create", "none", null, ""],
  ["cold-stored", "create", "saved", 10, ""],
  ["cold-undrawn", "create", "none", null, ""],
  ["cold-stop", "create", "none", null, ""],
  ["cold-question", "create", "saved", 10, ""],
  ["undrawn", "play", "none", null, unmatchedNotice],
  ["question", "play", "none", null, unmatchedNotice],
  ["question-saved", "play", "saved", 10, storedNotice],
  ["rejected-write", "play", "saved", 72, "Your newest play position could not be saved first."],
  ["new-writer", "play", "saved", 10, ""],
  ["mismatch", "play", "saved", 10, storedNotice],
  ["changed-profile", "play", "saved", 10, storedNotice],
  ["incompatible-profile", "play", "saved", null, outdatedNotice],
  ["incompatible", "create", "bad", null, outdatedNotice],
  ["home", "create", "bad", null, outdatedNotice],
  ["ahead-bad", "create", "bad", null, outdatedNotice],
  ["ahead-empty", "create", "none", null, outdatedNotice],
  [
    "stale",
    "create",
    "none",
    null,
    "This ZIP leaves out saved play positions, the map and play history. Download them from the tab with the latest game.",
  ],
  ["timeout", "play", "saved", 10, historyNotice + " " + storedNotice],
] as const) {
  test(`Project file notice for ${name}`, async (t) => {
    const source =
      name.includes("undrawn") || name === "stale"
        ? "return;"
        : name === "cold-stop"
          ? "v200=77;load.pic(v200);return;"
          : name.includes("question")
            ? 'load.pic(v0);draw.pic(v0);show.pic();if(isset(f81)){get.num("Door?",v90);}return;'
            : undefined;
    const { container, files } = gameContainer(source);
    const live = workerHarness(container);
    const { ctx } = live;
    onWorkerMessage(ctx, { type: "boot", files, words: [], progressMode: mode });
    ctx.fns.stopTimers();
    ctx.fns.poll(true);
    if (name === "cold-stop") assert.ok(ctx.run.cycle.stopped);
    ctx.run.engine!.vars[80] = 10;
    const previous =
      storage === "saved"
        ? bytesToB64(ctx.run.engine!.autosaveImage()!)
        : storage === "bad"
          ? "YmFk"
          : undefined;
    ctx.run.engine!.vars[80] = 72;
    if (name.includes("question")) {
      ctx.run.engine!.flags[81] = 1;
      ctx.fns.tickEngine();
      assert.ok(ctx.run.engine!.hostInteractionPending);
    } else if (mode === "play") enterCreateRun(ctx);
    const profile =
      name === "changed-profile" ? "2.917" : name === "incompatible-profile" ? "2.411" : undefined;
    if (profile) {
      installProjectRestart(
        ctx,
        detachedEngine(ctx.run.engine!, container.files, PROFILES[profile], ctx.host),
      );
      ctx.fns.tickEngine();
    }
    ctx.run.engine!.vars[80] = 99;
    const { opened, notice } = await downloadWorker(t, live, name, previous);
    if (profile) assert.equal(opened.profile, profile);
    const checkpoint = opened.progress?.autosave;
    if (expected === null) assert.ok(!checkpoint, "no playable position");
    else {
      assert.ok(checkpoint);
      const restored = new Engine(
        openContainer(new Map(Object.entries(opened.files))),
        HOST,
        undefined,
        { profile: opened.profile! },
      );
      restored.restoreImage(Buffer.from(checkpoint.image, "base64"));
      assert.equal(restored.vars[80], expected);
      if (expected === 10) assert.ok(checkpoint.image === previous);
    }
    assert.equal(notice, note ? "Downloaded the game. " + note : "");
    // Without a stored position the backup of the saved version itself is complete.
    assert.equal(!!opened.backupWarning, note !== "" && name !== "ahead-empty");
  });
}
