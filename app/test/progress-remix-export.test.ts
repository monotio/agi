/**
 * Installed conversations use the physical locator, and exports return a typed
 * progressTarget beside the released { data, progressKey } shape.
 *
 * Real IndexedDB fixture, real saved-body APIs, fake worker and link seams
 * only — the same pattern worker-studio-commit.test.ts drives.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { memoryStorage } from "./storageFixture.ts";
import { testProjectId } from "./identity.ts";
import { useGameLifecycle, type GameLifecycleOptions } from "../src/engine/useGameLifecycle.ts";
import type { ResumeBootCarrier } from "../src/saves/useAutosaveController.ts";
import {
  useAuthoringController,
  type PowerUpUiState,
} from "../src/authoring/useAuthoringController.ts";
import * as authoringStack from "../src/agent/authoringStack.ts";
import { bindProgressTarget } from "../src/project/progressBinding.ts";
import { gameRevision, updateBootedResources } from "../src/project/gameMetadata.ts";
import { parseProgressLocator, type ProgressTarget } from "../src/project/progressTarget.ts";
import {
  clearCachedGame,
  loadGameConversation,
  readHistoryLifetime,
  saveAuthoredGame,
  saveGameConversation,
  updateAuthoredGameFiles,
  type CachedGameData,
} from "../src/project/gameStorage.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { DownloadMovedError, type BootedGame } from "../src/project/gameTypes.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";

const records = installIndexedDbFixture();

// Progress/autosave records live in localStorage; this file is one process.
const localValues = memoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: localValues,
});

const STUB: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };
/** Two installations' shared vocabulary spelling, as released storage knew it. */
const SHARED_HASH = "sharedhash-sharedhash";

// PICTURE editor's red picture and its same-bytes rename (the source-only edit).
const BLUE = ["vis 1", "fill 80,80", "end"].join("\n");
const RED = ["vis 4", "fill 80,80", "end"].join("\n");
const compile = (source: string) =>
  compilePictureSource(source, { profile: DEFAULT_V2_PROFILE }).bytes;

/** The worker's install ack, answered at once for the bytes sent. */

function powerUpUi(): PowerUpUiState {
  return {
    mode: "remix",
    messages: [],
    open: false,
    needsConfig: false,
    busy: false,
    feedStart: 0,
    reply: "",
    room: 1,
    error: "",
  };
}

/** A minimal real container a session and a commit can open. */
function testFiles(picture?: Uint8Array): Record<string, Uint8Array> {
  const c = createContainer();
  c.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  c.putResource("logic", 1, assembleLogic("return;", { dictionary: new Map() }).payload);
  if (picture) c.putResource("picture", 1, picture);
  return { ...Object.fromEntries(c.files), "WORDS.TOK": buildWordsTok([]) };
}

/** A booted installed edition with its physical target bound, the way B1's boot binds it. */
async function installedGame(
  folder: string,
  files: Record<string, Uint8Array>,
  hash = SHARED_HASH,
): Promise<BootedGame> {
  const game: BootedGame = {
    installed: true,
    folder,
    hash,
    alias: "shared-edition",
    title: folder,
    revision: await gameRevision(files),
    files,
    words: [],
  };
  assert.ok(bindProgressTarget(game), "the installed boot binds");
  return game;
}

function controllerRig(game: BootedGame) {
  const worker = { postMessage() {} } as unknown as Worker;
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: powerUpUi(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => worker,
    query: async <T>(type: string): Promise<T> => {
      if (type === "exportFiles") return game.files as T;
      if (type === "state") return { room: 1, profile: "2.936" } as T;
      return null as T;
    },
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
    loadAuthoring: async () => authoringStack,
  });
  return controller;
}

test("installed editions sharing a vocabulary hash read and write conversations under their own locators", async () => {
  const files = testFiles();
  const gameA = await installedGame("Ember ünï Tale", files);
  const gameB = await installedGame("ember-tale", files);
  const locatorA = gameA.progressTarget!.locator;
  const locatorB = gameB.progressTarget!.locator;
  assert.notEqual(locatorA, locatorB, "same hash, different folders: different physical addresses");

  // A's own record and a released-spelling decoy under the shared hash.
  await saveGameConversation(locatorA, {
    provider: "stub",
    model: "earlier-model",
    transcript: [{ turn: "alpha-talk" }],
    authoringState: { chat: [{ role: "user", text: "alpha chat" }] },
  });
  await saveGameConversation(SHARED_HASH, {
    provider: "stub",
    model: "earlier-model",
    transcript: [{ turn: "hash-decoy" }],
    authoringState: { chat: [{ role: "user", text: "decoy chat" }] },
  });

  // A's session continues A's record — never the decoy the shared hash holds.
  const rigA = controllerRig(gameA);
  const sessionA = await rigA.createGameSession(gameA, STUB);
  assert.equal(
    JSON.stringify(sessionA.getTranscript()).includes("alpha-talk"),
    true,
    "the locator's conversation continues",
  );
  assert.equal(JSON.stringify(sessionA.getTranscript()).includes("hash-decoy"), false);
  assert.deepEqual(sessionA.getMessages(), [{ role: "user", text: "alpha chat" }]);

  // B's session starts clean: neither the decoy nor A's record leaks across.
  const rigB = controllerRig(gameB);
  const sessionB = await rigB.createGameSession(gameB, STUB);
  assert.equal(sessionB.getTranscript().length, 0);
  assert.deepEqual(sessionB.getMessages(), []);

  // B's settings write lands under B's locator alone.
  rigB.setSession(sessionB);
  await rigB.updateAiConfig({ ...STUB, model: "another-model" });
  const written = records.get(`conversation/${locatorB}`) as
    { format?: string; version?: number; model?: string } | undefined;
  assert.equal(written?.format, "monotio.agi.conversation");
  assert.equal(written?.version, 1, "the released conversation record layout is unchanged");
  assert.equal(written?.model, "another-model");
  assert.equal(records.has(`conversation/${SHARED_HASH}`), true, "the decoy was only ever seeded");
  assert.deepEqual(await loadGameConversation(SHARED_HASH), {
    provider: "stub",
    model: "earlier-model",
    transcript: [{ turn: "hash-decoy" }],
    authoringState: { chat: [{ role: "user", text: "decoy chat" }] },
  });
});

/** A lifecycle over the running game; the link answers its one export query. */
function exportLifecycle(game: BootedGame) {
  const lifecycle = useGameLifecycle({
    state: { phase: "running", powerUp: { busy: false } },
    authoring: {
      getSession: () => null,
      assembleExportData: (
        data: CachedGameData,
        g: BootedGame,
        _session: null,
        out: Record<string, Uint8Array>,
      ) => ({ ...data, files: out, words: g.words }),
    },
    link: { query: async () => game.files },
    logAgent: () => {},
  } as unknown as GameLifecycleOptions);
  lifecycle.setBootedGame(game);
  return lifecycle;
}

test("a live export names the installation's logical id and returns its physical binding", async () => {
  const files = testFiles();
  const game = await installedGame("quest ünï dûx", files);
  const target = game.progressTarget!;
  const exported = await exportLifecycle(game).exportCurrentGame();
  assert.equal(exported.progressKey, target.locator, "progressKey is the bound locator");
  assert.equal(exported.progressTarget?.locator, exported.progressKey, "locator equality");
  assert.equal(exported.data.projectId, target.identity.project);
  assert.ok(String(exported.data.projectId).startsWith("installed-"), "a valid logical id");
  assert.equal(parseProgressLocator(exported.data.projectId), null, "never a colon locator");
  assert.notEqual(exported.data.projectId, SHARED_HASH);
});

test("a saved project's export returns its body-epoch binding; a removed body exports without one", async (t) => {
  const files = testFiles();
  const projectId = testProjectId("export-saved");
  await saveAuthoredGame(projectId, {
    title: "Saved game",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
  });
  t.after(() => clearCachedGame(projectId));
  const epoch = (await readHistoryLifetime(projectId))!;
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Saved game",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: epoch,
  };
  bindProgressTarget(game);
  const exported = await exportLifecycle(game).exportCurrentGame();
  assert.equal(exported.progressKey, `project:${projectId}:${epoch}`);
  assert.equal(exported.progressTarget?.locator, exported.progressKey);
  assert.equal(exported.data.projectId, projectId);

  // The body deleted in another tab: the in-memory game still downloads,
  // but no physical binding grants progress writes or adoption.
  const removed: BootedGame = {
    installed: false,
    projectId,
    title: "Saved game",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: null,
    removed: true,
    authoredGame: {
      projectId,
      title: "Saved game",
      authoredAt: "",
      files,
      words: [],
    },
  };
  bindProgressTarget(removed);
  assert.equal(removed.progressTarget, undefined, "a deleted lifetime binds nothing");
  const abandoned = await exportLifecycle(removed).exportCurrentGame();
  assert.equal(abandoned.progressTarget, undefined);
  assert.equal(abandoned.progressKey, projectId, "the historical spelling, not a bound locator");
  assert.equal(abandoned.data.projectId, projectId);
});

test("an export racing a save refuses rather than pair new files with a stale binding", async (t) => {
  const files = testFiles(compile(BLUE));
  const projectId = testProjectId("export-keep-race");
  assert.equal(
    await saveAuthoredGame(projectId, {
      title: "Kept",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
    }),
    true,
  );
  t.after(() => clearCachedGame(projectId));
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Kept",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
  };
  assert.ok(bindProgressTarget(game));
  const captured = game.progressTarget!;
  // The export's worker query is the controlled await: it resolves only
  // after the save below has moved the same game on.
  let release!: () => void;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lifecycle = useGameLifecycle({
    state: { phase: "running", powerUp: { busy: false } },
    link: {
      query: async () => {
        reached();
        await hold;
        return game.files;
      },
    },
    logAgent: () => {},
  } as unknown as GameLifecycleOptions);
  lifecycle.setBootedGame(game);
  const exporting = lifecycle.exportCurrentGame();
  await waiting;

  // The save the running game confirms: the same game object and the same
  // body-epoch locator, under a new bound revision.
  const kept = testFiles(compile(RED));
  assert.equal(await updateAuthoredGameFiles(projectId, kept), true);
  await updateBootedResources(game, kept);
  bindProgressTarget(game);
  assert.equal(game.progressTarget!.locator, captured.locator, "the body epoch keeps its locator");
  assert.notEqual(game.progressTarget!.identity.revision, captured.identity.revision);
  release();

  // Pairing the committed bytes with the captured stale binding is refused.
  await assert.rejects(exporting, DownloadMovedError);

  // A settled export still works and returns the rebound identity, coherent
  // with the bytes it carries.
  const exported = await exportLifecycle(game).exportCurrentGame();
  assert.equal(exported.progressTarget, game.progressTarget);
  assert.equal(exported.progressKey, game.progressTarget!.locator);
  assert.equal(
    exported.progressTarget!.identity.revision,
    await gameRevision(exported.data.files),
    "the returned binding identifies the exported resources",
  );
});

/** The quit path: the ended note keeps the game's identity, nothing else saves. */
function quitHarness() {
  const calls: string[] = [];
  const state = {
    leaving: false,
    phase: "running",
    gameEnded: null as {
      projectId: string;
      title: string;
      progressTarget?: ProgressTarget;
    } | null,
    powerUp: { busy: false },
    walkthrough: { active: false, status: "stopped" },
  };
  const noop = () => {};
  const lifecycle = useGameLifecycle({
    state,
    audio: { stop: noop, setPaused: noop },
    hook: {},
    logAgent: noop,
    authoring: { getSession: () => null, resetSession: noop },
    autosave: {
      // The quit path invalidates any armed resume before it departs; no
      // intent exists here, so an ordinary departure proceeds and a foreign
      // carrier would refuse.
      beginResumeBoot: (carrier?: ResumeBootCarrier) => carrier === undefined,
      flushAutosaveDetailed: async () => ({ status: "saved" }),
      clearAutosave: noop,
      reset: noop,
      resetScreen: noop,
    },
    link: {
      query: async (kind: string) => {
        calls.push(kind);
        return true;
      },
      terminateWorker: () => calls.push("terminate"),
      drainPendingQueries: noop,
      clearShake: noop,
    },
    testRecorder: { reset: noop },
    pauseEngine: noop,
    resumeEngine: noop,
    abortWalkthrough: noop,
    promptCancel: noop,
    drainHistoryCommits: async () => {},
    nextSessionId: noop,
    setActiveReplaySeed: noop,
    stopHistoryWriter: noop,
    resetPauseOwners: noop,
    resetHistoryView: noop,
    releaseAgentAudioPreviews: noop,
  } as unknown as GameLifecycleOptions);
  return { calls, state, lifecycle };
}

test("a quit installation names its minted logical id and keeps its physical target separate", async () => {
  const files = testFiles();
  const gameA = await installedGame("quest ünï dûx", files);
  const gameB = await installedGame("quest-duplicate", files);
  assert.notEqual(gameA.progressTarget!.locator, gameB.progressTarget!.locator);

  const { state, lifecycle } = quitHarness();
  lifecycle.setBootedGame(gameA);
  await lifecycle.gameQuit();
  const ended = state.gameEnded!;
  assert.equal(ended.projectId, gameA.progressTarget!.identity.project);
  assert.ok(String(ended.projectId).startsWith("installed-"));
  assert.equal(parseProgressLocator(ended.projectId), null, "no colon locator as project id");
  assert.notEqual(ended.projectId, SHARED_HASH, "never the shared alias spelling");
  assert.equal(ended.progressTarget?.locator, gameA.progressTarget!.locator);
  assert.equal(ended.progressTarget?.kind, "installed");
});

test("a quit saved project keeps its logical id and physical target", async (t) => {
  const files = testFiles();
  const projectId = testProjectId("quit-saved");
  await saveAuthoredGame(projectId, {
    title: "Quiz Game",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
  });
  t.after(() => clearCachedGame(projectId));
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Quiz Game",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
  };
  bindProgressTarget(game);
  const { state, lifecycle } = quitHarness();
  lifecycle.setBootedGame(game);
  await lifecycle.gameQuit();
  assert.equal(state.gameEnded!.projectId, projectId);
  assert.equal(
    state.gameEnded!.progressTarget?.locator,
    `project:${projectId}:${await readHistoryLifetime(projectId)}`,
  );
});
