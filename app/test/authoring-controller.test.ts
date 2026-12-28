import { waitUntil } from "./async.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { reactive } from "vue";
import {
  STALE_SAVE_MESSAGE,
  useAuthoringController,
  type PowerUpUiState,
  type RoomGenerationUiState,
} from "../src/authoring/useAuthoringController.ts";
import { ResourceCommitError, advanceAuthoring } from "../src/project/projectTransaction.ts";
import { openProjectSession, type ProjectSession } from "../src/project/projectSession.ts";
import { projectPlan } from "../../src/authoring/world.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { createPauseHolds } from "../src/engine/pauseHolds.ts";
import { saveTests } from "../src/authoring/saveTests.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import * as authoringStack from "../src/agent/authoringStack.ts";
import { AUTHORING_LOAD_FAILED, type AuthoringLoader } from "../src/agent/authoringLoader.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { memoryStorage } from "./storageFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";

import { testProjectId, testRevision } from "./identity.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import {
  saveAuthoredGame,
  clearCachedGame,
  generationOf,
  getStorageKey,
  loadAuthoredGame,
  readHistoryLifetime,
  updateAuthoredGameFiles,
  updateGameConversation,
  updateAuthoredReferences,
  updateProjectConversation,
  commitProject,
} from "../src/project/gameStorage.ts";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import { bytesToBase64 } from "../../src/crypto.ts";
import { resourceSetHint } from "../../src/agent/authoringState.ts";
import type { HistoryBoot } from "../../src/agent/history.ts";
import type { BootedGame } from "../src/project/gameTypes.ts";
import { WorkerQueryTimeoutError } from "../src/engine/workerQueries.ts";

installWebLocksFixture();

const records = installIndexedDbFixture();

/** A plan that names rooms 2 to 41, for the World map to build. */
const PLANNED = writeProjectWorkspace({
  world: JSON.stringify({
    rooms: Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        index + 2,
        { title: "Planned", description: "", exits: {} },
      ]),
    ),
  }),
});

function createMockPowerUp(): PowerUpUiState {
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

/** The worker's install ack, answered at once for the bytes sent. */

const mockConfig: LlmConfig = {
  provider: "stub",
  apiKey: "test",
  model: "test-model",
};

test("closePowerUp closes the bubble and resumes the engine", () => {
  const powerUp = createMockPowerUp();
  powerUp.open = true;
  let resumed = false;

  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async () => assert.fail("query should not be called"),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {
      resumed = true;
    },
    getBootedGame: () => null,
    flushAutosave: async () => {},
  });

  controller.closePowerUp();
  assert.equal(powerUp.open, false);
  assert.equal(resumed, true);
  powerUp.open = true;
  powerUp.busy = true;
  resumed = false;
  controller.closePowerUp();
  assert.equal(powerUp.open, false);
  assert.equal(resumed, true);
  assert.equal(powerUp.busy, true, "dismissal preserves the actual task's busy state");
});

test("a request runtime refuses an engine replaced during its query", async () => {
  const pending = Promise.withResolvers<unknown>();
  let worker = {} as Worker;
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => worker,
    query: async <T>() => (await pending.promise) as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => null,
    flushAutosave: async () => {},
  });
  const runtime = controller.getAgentRuntime();
  const result = runtime.engine!.state();
  worker = {} as Worker;
  pending.resolve({ room: 2 });
  await assert.rejects(Promise.resolve(result), /running game changed/);
  await assert.rejects(runtime.nativeFiles!(), /running game changed/);
});

for (const admission of ["committed", "restartRequired", "deferred", "deferred-revert"] as const) {
  test(`a task retains live inspection after its own ${admission} auto-approved edit`, async (t) => {
    const documents = {
      "logic:0": "return;",
      "logic:1": "return;",
      "picture:1": "vis 1\nfill 0,0\nend\n",
      words: '[["look",1]]',
    };
    const image = compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      documents,
      profileId: "2.936",
    });
    const game: BootedGame = {
      installed: false,
      projectId: testProjectId(`runtime-own-${admission}`),
      title: "Test",
      files: Object.fromEntries(image.files()),
      words: [["look", 1]],
      revision: computeResourceRevision(Object.fromEntries(image.files())),
    };
    const initialRevision = game.revision;
    let admissions = 0;
    const deferred = admission === "deferred" || admission === "deferred-revert";
    let nativeReady = !deferred;
    let firstOwnRevision = initialRevision;
    const boundary = Promise.withResolvers<void>();
    t.after(() => boundary.resolve());
    const project = openProjectSession({
      data: {
        projectId: game.projectId!,
        title: game.title,
        authoredAt: "",
        files: game.files,
        words: game.words,
        workspace: writeProjectWorkspace(documents),
      },
      lifetime: "test",
      admission: {
        runToken: "test",
        async admit() {
          return {
            status: !nativeReady
              ? "deferred"
              : admissions++ === 0 && admission === "restartRequired"
                ? "restartRequired"
                : "committed",
            expected: null,
            current: null,
            patchGeneration: 1,
          };
        },
      },
      boundary: () => boundary.promise,
      publish(snapshot, data, outcome) {
        if (outcome?.status === "committed" || outcome?.status === "unchanged") {
          game.files = structuredClone(data.files);
          game.revision = snapshot.lastAdmissibleBuild!.identity.revision;
        }
      },
      async write(request) {
        return {
          commitId: request.commitId,
          workspaceId: request.workspaceId,
          candidateHash: "a",
          documents: request.documents,
          saved: {
            ...request.expected!,
            generation: request.expected!.generation + 1,
            buildId: request.buildId,
          },
        };
      },
    });
    t.after(() => project.dispose());
    const worker = {} as Worker;
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getWorker: () => worker,
      getProjectSession: () => project,
      query: async <T>(type: string) =>
        (type === "exportFiles" ? game.files : type === "state" ? { room: 1 } : []) as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
    });
    const results: {
      toolCallId: string;
      result: { success: boolean; error?: string | undefined };
    }[] = [];
    let step = 0;
    let capturedRuntime: ReturnType<typeof controller.getAgentRuntime> | undefined;
    const agent = createWorkspaceAgent({
      session: project,
      profileId: "2.936",
      config: () => mockConfig,
      runtime: () => (capturedRuntime = controller.getAgentRuntime()),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        async sendUserMessage() {
          return { toolCalls: [{ id: "before", name: "read_room", input: { room: 1 } }] };
        },
        appendToolResults(entries) {
          results.push(...entries);
        },
        async complete() {
          if (step++ === 0)
            return {
              toolCalls: [
                {
                  id: "edit",
                  name: "propose_changes",
                  input: {
                    label: "Repaint",
                    changes: [{ key: "picture:1", content: "vis 2\nfill 0,0\nend\n" }],
                  },
                },
              ],
            };
          if (step === 2) {
            firstOwnRevision = project.model.capture().lastAdmissibleBuild!.identity.revision;
            assert.equal(game.revision === initialRevision, admission !== "committed");
            return { toolCalls: [{ id: "after", name: "read_room", input: { room: 1 } }] };
          }
          if (step === 3)
            return {
              toolCalls: [
                {
                  id: "edit-again",
                  name: "propose_changes",
                  input: {
                    label: "Improve",
                    changes: [
                      {
                        key: "picture:1",
                        content:
                          admission === "deferred-revert"
                            ? documents["picture:1"]
                            : "vis 3\nfill 0,0\nend\n",
                      },
                    ],
                  },
                },
              ],
            };
          if (step === 4)
            return { toolCalls: [{ id: "after-again", name: "read_room", input: { room: 1 } }] };
          return { toolCalls: [], text: "Inspected the result." };
        },
      }),
    });
    agent.autoApprove = true;
    await agent.send("Repaint, then inspect the live result");
    assert.equal(
      results.find((entry) => entry.toolCallId === "before")?.result.success,
      true,
      JSON.stringify(results),
    );
    assert.equal(
      results.find((entry) => entry.toolCallId === "edit")?.result.success,
      true,
      JSON.stringify(results),
    );
    assert.equal(
      results.find((entry) => entry.toolCallId === "after")?.result.success,
      true,
      JSON.stringify(results),
    );
    assert.equal(
      results.find((entry) => entry.toolCallId === "edit-again")?.result.success,
      true,
      JSON.stringify(results),
    );
    assert.equal(
      results.find((entry) => entry.toolCallId === "after-again")?.result.success,
      true,
      JSON.stringify(results),
    );
    assert.equal(project.history.capture().commits.length, 3);
    if (admission === "deferred-revert") {
      assert.equal(game.revision, initialRevision);
      await capturedRuntime!.engine!.state();
      game.revision = firstOwnRevision;
      await assert.rejects(
        Promise.resolve().then(() => capturedRuntime!.engine!.state()),
        /running game changed/,
      );
      game.revision = initialRevision;
      nativeReady = true;
      boundary.resolve();
      return;
    }
    if (admission === "deferred") {
      assert.equal(game.revision, initialRevision);
      await capturedRuntime!.engine!.state();
      nativeReady = true;
      boundary.resolve();
      await waitUntil(() => game.revision !== initialRevision, "the queued native image installs");
    }
    assert.notEqual(game.revision, initialRevision);
    assert.equal(game.revision, project.model.capture().lastAdmissibleBuild!.identity.revision);
    await capturedRuntime!.engine!.state();
    game.revision = testRevision("foreign-change");
    await assert.rejects(
      Promise.resolve().then(() => capturedRuntime!.engine!.state()),
      /running game changed/,
    );
  });
}

for (const reopened of [false, true]) {
  test(`closing during initialization releases its pause${reopened ? " and retires the old opening after reopen" : ""}`, async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    let queries = 0;
    const powerUp = createMockPowerUp();
    const pauseState = { paused: false };
    const pauseMessages: boolean[] = [];
    const holds = createPauseHolds({
      state: pauseState,
      post: (paused) => pauseMessages.push(paused),
      audio: { setPaused() {} },
    });
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp,
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getConversationMode: () => "play",
      getWorker: () => null,
      query: async <T>() => (await (queries++ === 0 ? first.promise : second.promise)) as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: holds.pauseEngine,
      resumeEngine: holds.resumeEngine,
      getBootedGame: () => null,
      flushAutosave: async () => {},
    });
    const opening = controller.openPowerUp(mockConfig);
    assert.equal(powerUp.busy, true);
    assert.equal(powerUp.opening, true, "AI settings stay available while the Agent opens");
    // The engine wrapper hides the drawer immediately before the controller closes it.
    powerUp.open = false;
    controller.closePowerUp();
    assert.equal(pauseState.paused, false);
    assert.deepEqual(holds.pauseOwners(), []);
    assert.equal(powerUp.busy, false);
    assert.equal(powerUp.opening, false);
    const replacement = reopened ? controller.openPowerUp(mockConfig) : undefined;
    if (reopened) {
      assert.equal(powerUp.open, true);
      assert.equal(powerUp.busy, true);
      assert.deepEqual(holds.pauseOwners(), ["powerUp"]);
    }
    first.resolve({ room: 17 });
    await opening;
    assert.equal(powerUp.room, 1, "the retired query cannot publish into the drawer");
    assert.equal(powerUp.busy, reopened);
    if (reopened) {
      second.resolve({ room: 23 });
      await replacement;
      assert.equal(powerUp.open, true);
      assert.equal(powerUp.room, 23);
      assert.equal(powerUp.busy, false);
      assert.equal(powerUp.opening, false);
      assert.deepEqual(holds.pauseOwners(), ["powerUp"]);
      controller.closePowerUp();
    }
    assert.equal(powerUp.open, false);
    assert.equal(pauseState.paused, false);
    assert.deepEqual(holds.pauseOwners(), []);
    assert.deepEqual(pauseMessages, reopened ? [true, false, true, false] : [true, false]);
  });
}

test("opening the Agent pauses the game and names its room", async () => {
  const powerUp = createMockPowerUp();
  let paused = false;

  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>(type: string): Promise<T> => {
      if (type === "state") {
        return { room: 42, profile: "2.936" } as T;
      }
      throw new Error(`Unexpected query: ${type}`);
    },
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {
      paused = true;
    },
    resumeEngine: () => {},
    getBootedGame: () => null,
    flushAutosave: async () => {},
  });

  await controller.openPowerUp(mockConfig);
  assert.equal(paused, true);
  assert.equal(powerUp.open, true);
  assert.equal(powerUp.room, 42);
  assert.equal(powerUp.busy, false);
});

for (const outcome of [
  "ready",
  "reset",
  "failed-reset",
  "closed",
  "closed-reopened",
  "mode",
  "replaced",
  "installed-replaced",
  "commit-refused",
  "no-game",
] as const) {
  test(`AI settings held by Agent opening ${outcome === "ready" ? "apply after attachment" : `reject ${outcome} ownership`}`, async () => {
    const pending = Promise.withResolvers<void>();
    const powerUp = createMockPowerUp();
    let mode: "play" | "create" = "play";
    let game: BootedGame | null =
      outcome === "installed-replaced"
        ? {
            installed: true,
            title: "Installed",
            files: createTestFiles(),
            words: [],
            revision: computeResourceRevision(createTestFiles()),
          }
        : null;
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp,
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getConversationMode: () => mode,
      getWorker: () => null,
      query: async <T>() => {
        await pending.promise;
        return { room: 1 } as T;
      },
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
    });
    const author = AgentSession.fromAuthoredData(mockConfig, () => {}, createTestFiles(), []);
    if (outcome !== "no-game") controller.setSession(author);
    const opening = controller.openPowerUp(mockConfig);
    let settled = false;
    let commits = 0;
    const applying = controller.updateAiConfig({ ...mockConfig, model: "next-model" }, () => {
      commits++;
      if (outcome === "commit-refused") throw new Error("Settings storage refused the write.");
    });
    const observed = applying.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    await Promise.resolve();
    assert.equal(settled, false, "settings wait for the held attachment");
    if (outcome === "reset" || outcome === "failed-reset") {
      controller.resetSession();
      controller.setSession(author);
      powerUp.error = "Replacement notice.";
      powerUp.busy = true;
    }
    if (outcome === "closed") powerUp.open = false;
    let reopening: Promise<void> | undefined;
    if (outcome === "closed-reopened") {
      controller.closePowerUp();
      reopening = controller.openPowerUp(mockConfig);
    }
    if (outcome === "mode") mode = "create";
    if (outcome === "replaced" || outcome === "installed-replaced")
      game = {
        installed: outcome === "installed-replaced",
        title: "Replacement",
        files: createTestFiles(),
        words: [],
        revision: computeResourceRevision(createTestFiles()),
      };
    if (outcome === "failed-reset") pending.reject(new Error("Retired opening failure."));
    else pending.resolve();
    await opening;
    await reopening;
    if (outcome === "reset" || outcome === "failed-reset") {
      assert.equal(powerUp.error, "Replacement notice.");
      assert.equal(powerUp.busy, true);
    }
    const error = await observed;
    if (outcome === "ready" || outcome === "no-game") {
      assert.equal(error, null);
      assert.equal(commits, 1);
      assert.equal(
        controller.getSession()?.getProviderContext().model,
        outcome === "no-game" ? undefined : "next-model",
      );
    } else {
      // The notice names what happened: a closed Agent asks for another Save.
      assert.match(
        String(error),
        outcome === "closed" || outcome === "closed-reopened"
          ? /^Error: The Agent closed before the settings applied\. Save again\.$/
          : /game changed|current agent task|Settings storage refused/,
      );
      assert.equal(commits, outcome === "commit-refused" ? 1 : 0);
      assert.equal(controller.getSession(), author);
      assert.equal(author.getProviderContext().model, mockConfig.model);
    }
  });
}

test("resetSession cancels the session's waiting task", async () => {
  const powerUp = createMockPowerUp();
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async () => assert.fail("query should not be called"),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => null,
    flushAutosave: async () => {},
  });

  const author = AgentSession.fromAuthoredData(mockConfig, () => {}, createTestFiles(), []);
  controller.setSession(author);
  const task = author.task.run(async () => {
    author.task.pause("Waiting.");
    await author.task.checkpoint(false);
  });
  const cancelled = assert.rejects(task, /cancel/i);
  await waitUntil(() => author.task.snapshot().status === "paused", "the task did not pause");
  controller.resetSession();
  await cancelled;
  assert.equal(controller.getSession(), null);
});

function installLocalStorageMock(t: { after: (fn: () => void) => void }): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: memoryStorage(),
  });
}

function createTestFiles(): Record<string, Uint8Array> {
  const c = createContainer();
  c.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  return { ...Object.fromEntries(c.files), "WORDS.TOK": buildWordsTok([]) };
}

test("handleRoomAuthoring establishes on-demand session for imported authorable project and creates room", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("imported-authorable-proj");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Imported Authorable Game",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    roomGeneration: true,
    imported: true,
  });

  const bootedGame: BootedGame = {
    installed: false,
    projectId,
    title: "Imported Authorable Game",
    revision: await gameRevision(files),
    files,
    words: [],
  };

  const powerUp = createMockPowerUp();
  let agentHandled = false;
  const mockAgent = {
    handle: async () => {
      agentHandled = true;
      return "Room created successfully";
    },
  };

  const activeConfig: LlmConfig = {
    provider: "stub",
    apiKey: "",
    model: "offline-stub",
  };

  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => bootedGame,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => activeConfig,
  });

  assert.equal(controller.getSession(), null);

  const result = await controller.handleRoomAuthoring(
    { op: "room", context: { room: 2 } },
    mockAgent,
    () => {},
  );

  assert.equal(result, "Room created successfully");
  assert.equal(agentHandled, true);
  assert.notEqual(controller.getSession(), null);
  assert.equal(powerUp.needsConfig, false);

  await clearCachedGame(projectId);
});

test("handleRoomAuthoring moves the booted game to the revision it saved once the game confirms it", async (t) => {
  // A later conversation save compares the booted revision with storage; a room
  // written mid-play that left it behind made every later turn look stale.
  // The worker installs the room as its answer, after this turn returns, so
  // the booted game follows when the running game confirms the saved files.
  installLocalStorageMock(t);
  const projectId = testProjectId("jit-room-revision");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "JIT Room Game",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    roomGeneration: true,
  });
  const bootedGame: BootedGame = {
    installed: false,
    projectId,
    title: "JIT Room Game",
    revision: await gameRevision(files),
    files,
    words: [],
  };
  const room = assembleLogic("return;", { dictionary: new Map() }).payload;
  const exported = Promise.withResolvers<Record<string, Uint8Array>>();
  const confirming = Promise.withResolvers<void>();
  let confirmation: Promise<string | undefined> | undefined;
  const worker = { postMessage() {} } as unknown as Worker;
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => worker,
    query: async <T>(type: string) => {
      assert.equal(type, "exportFiles");
      confirming.resolve();
      return (await exported.promise) as T;
    },
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => bootedGame,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
  });
  await controller.handleRoomAuthoring(
    { op: "room", context: { room: 2 } },
    {
      handle: async () => {
        controller.getSession()!.state.container.putResource("logic", 2, room);
        return "Room created";
      },
    },
    () => {},
    {
      session: null,
      current: () => true,
      confirming(install) {
        confirmation = install;
      },
    },
  );

  const stored = await loadAuthoredGame(projectId);
  assert.ok(stored);
  assert.equal(bootedGame.revision, await gameRevision(files), "not before the game holds it");
  assert.ok(confirmation, "the opening can wait for confirmation before reading storage");
  controller.roomAnswered();
  await confirming.promise;
  assert.equal(bootedGame.revision, await gameRevision(files));
  // The next write waits the confirmation out instead of reading it as stale.
  const nextWrite = controller.updateAiConfig({ ...mockConfig, model: "next-model" });
  exported.resolve(stored.files);
  const revision = await gameRevision(stored.files);
  assert.equal(await confirmation, revision);
  await nextWrite;
  assert.equal((await loadAuthoredGame(projectId))!.model, "next-model");
  assert.equal(bootedGame.revision, revision);
  assert.notEqual(bootedGame.revision, await gameRevision(files));
  assert.equal(bootedGame.behindStorage, undefined);

  await clearCachedGame(projectId);
});

for (const delivery of ["publish", "cancel", "replace", "failure"] as const) {
  test(`Tests are documents: saving tests during room answer delivery preserves cancellation (${delivery})`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`owned-room-checkpoint-${delivery}`);
    const initial = openContainer(new Map(Object.entries(createTestFiles())));
    initial.putResource("logic", 1, assembleLogic("return;", { dictionary: new Map() }).payload);
    const files = Object.fromEntries(initial.files);
    await saveAuthoredGame(projectId, {
      title: "JIT Room Game",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
      roomGeneration: true,
    });
    const bootedGame: BootedGame = {
      installed: false,
      projectId,
      title: "JIT Room Game",
      revision: await gameRevision(files),
      files,
      words: [],
    };
    const data = (await loadAuthoredGame(projectId))!;
    const writeGate = Promise.withResolvers<void>();
    let holdWrite = false;
    const reachedWrite = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    t.after(() => writeGate.resolve());
    const project = openProjectSession({
      data,
      lifetime: (await readHistoryLifetime(projectId))!,
      admission: {
        runToken: "room-run",
        admit: async () => assert.fail("the worker already installed the room answer"),
        admitPreparedRoom: async () => ({
          status: "committed",
          expected: null,
          current: null,
          patchGeneration: 1,
        }),
      },
      async write(request) {
        if (holdWrite) {
          reachedWrite.resolve();
          await writeGate.promise;
          if (delivery === "failure") throw new Error("Browser storage refused the room write.");
        }
        return (await commitProject(request)).receipt;
      },
      publish(snapshot, saved) {
        bootedGame.files = saved.files;
        bootedGame.revision = snapshot.lastAdmissibleBuild!.identity.revision;
      },
    });
    t.after(() => project.dispose());
    let checkpoints = 0;
    const errors: string[] = [];
    const room = assembleLogic("return;", { dictionary: new Map() }).payload;
    // The running game answers with what it holds: the room once the answer landed.
    let running = files;
    const worker = { postMessage() {} } as unknown as Worker;
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getWorker: () => worker,
      query: async <T>(type: string) => (type === "exportFiles" ? (running as T) : (null as T)),
      logAgent: (kind, message) => {
        if (kind === "error") {
          errors.push(message);
          finished.resolve();
        }
      },
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => bootedGame,
      flushAutosave: async () => {
        assert.equal(bootedGame.revision, computeResourceRevision(running));
        assert.equal(project.saveStatus().state, "saved");
        checkpoints++;
        finished.resolve();
      },
      getProjectSession: () => project,
      configForGame: (_p, config) => config,
      getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
    });
    t.after(() => controller.resetSession());
    await controller.handleRoomAuthoring(
      { op: "room", context: { room: 2 } },
      {
        handle: async () => {
          controller.getSession()!.state.container.putResource("logic", 2, room);
          return "Room created";
        },
      },
      () => {},
    );

    assert.equal(checkpoints, 0, "the host answer has not been delivered");
    const test = {
      kind: "merge",
      tests: [{ name: "between answer and save", room: 1, steps: [], expect: null }],
    } as const;
    await saveTests(project, test);
    assert.match(String(project.model.capture().read("tests")!.content), /between answer and save/);
    if (delivery === "cancel" || delivery === "replace") {
      if (delivery === "cancel") controller.stopRoomGeneration();
      else controller.resetSession();
      controller.roomAnswered();
      await project.flush();
      assert.equal(checkpoints, 0);
      assert.equal(project.model.capture().read("logic:2"), undefined);
      await saveTests(project, test);
    } else {
      const answered = openContainer(new Map(Object.entries(files)));
      answered.putResource("logic", 2, room);
      running = Object.fromEntries(answered.files);
      holdWrite = true;
      controller.roomAnswered();
      await Promise.race([reachedWrite.promise, finished.promise]);
      assert.deepEqual(errors, []);
      writeGate.resolve();
      if (delivery === "failure") {
        await waitUntil(() => controller.unsavedRoom() === null, "room publication settled");
        assert.equal(project.saveStatus().state, "failed");
        assert.equal(project.saveStatus().message, "Could not save. Retry");
        assert.equal(checkpoints, 0);
        assert.deepEqual(errors, [], "refused save surfaces via projectSave, not the error log");
        const stored = (await loadAuthoredGame(projectId))!;
        assert.equal(
          openContainer(new Map(Object.entries(stored.files))).getResource("logic", 2),
          null,
        );
      } else {
        await finished.promise;
        await project.flush();
        assert.equal(
          checkpoints,
          1,
          "a parked room gets a progress entry at its installed revision",
        );
        assert.ok(project.model.capture().read("logic:2"));
        const stored = (await loadAuthoredGame(projectId))!;
        assert.ok(openContainer(new Map(Object.entries(stored.files))).getResource("logic", 2));
        assert.deepEqual(errors, []);
        await saveTests(project, test);
      }
    }
    await clearCachedGame(projectId);
  });
}

for (const outcome of [
  "opened",
  "stopped",
  "failed",
  "replaced",
  "new game",
  "new worker",
] as const) {
  test(`a parked room follows its own project opening (${outcome})`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`parked-room-opening-${outcome.replaceAll(" ", "-")}`);
    const container = openContainer(new Map(Object.entries(createTestFiles())));
    const logic = assembleLogic("return;", { dictionary: new Map() }).payload;
    container.putResource("logic", 1, logic);
    const files = Object.fromEntries(container.files);
    await saveAuthoredGame(projectId, {
      title: "Room game",
      files,
      words: [],
      roomGeneration: true,
    });
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Room game",
      revision: computeResourceRevision(files),
      files,
      words: [],
    };
    let answered = false;
    const project = openProjectSession({
      data: (await loadAuthoredGame(projectId))!,
      lifetime: (await readHistoryLifetime(projectId))!,
      admission: {
        runToken: "owned-room",
        admit: async () => assert.fail("the room uses its native answer"),
        admitPreparedRoom: async () => {
          assert.ok(answered, "prepared admission follows the native answer");
          return { status: "committed", expected: null, current: null, patchGeneration: 1 };
        },
      },
    });
    t.after(() => project.dispose());
    const opening = Promise.withResolvers<typeof project | null>();
    const waiting = Promise.withResolvers<void>();
    let mounted: typeof project | null = null;
    let ownsOpening = true;
    let booted = game;
    let worker: Worker | null = null;
    const ui = reactive({
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      roomGeneration: null as RoomGenerationUiState | null,
    });
    const published = Promise.withResolvers<string | undefined>();
    const controller = useAuthoringController({
      state: ui,
      getWorker: () => worker,
      query: async <T>() => null as T,
      logAgent: (kind, message) => {
        if (kind === "error") published.resolve(message);
      },
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => booted,
      flushAutosave: async () => published.resolve(undefined),
      getProjectSession: () => mounted,
      configForGame: (_p, config) => config,
      getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
    });
    t.after(() => {
      controller.resetSession();
      opening.resolve(null);
    });
    let generated = false;
    const result = controller.handleRoomAuthoring(
      { op: "room", context: { room: 2 } },
      {
        handle: async () => {
          generated = true;
          controller.getSession()!.state.container.putResource("logic", 2, logic);
          return "Room created";
        },
      },
      () => {},
      {
        session: () => {
          waiting.resolve();
          return opening.promise;
        },
        current: (session) => ownsOpening && mounted === session,
      },
    );
    assert.equal(
      await Promise.race([waiting.promise, result]),
      undefined,
      "the room answer waits for the opening",
    );
    assert.equal(generated, false, "the agent starts from the opened project");
    if (outcome === "opened") {
      mounted = project;
      opening.resolve(project);
      assert.equal(await result, "Room created");
      assert.equal(project.model.capture().read("logic:2"), undefined);
      answered = true;
      controller.roomAnswered();
      assert.equal(await published.promise, undefined);
      assert.ok(project.model.capture().read("logic:2"), "room 2 is editable");
      await project.flush();
    } else {
      if (outcome === "stopped") {
        controller.stopRoomGeneration();
        assert.equal(await result, "", "Stop releases the parked request before the opening ends");
        mounted = project;
        opening.resolve(project);
      } else if (outcome === "failed") {
        opening.reject(new Error("The editor could not open."));
        await waitUntil(
          () => !!ui.roomGeneration?.error || ui.roomGeneration === null,
          "the opening failure is handled",
        );
        assert.equal(ui.roomGeneration, null, "an opening failure releases the room without Retry");
        assert.match(ui.powerUp.error, /reload/i);
      } else {
        if (outcome === "replaced") ownsOpening = false;
        if (outcome === "new game") booted = { ...game };
        if (outcome === "new worker") worker = { postMessage() {} } as unknown as Worker;
        mounted = project;
        opening.resolve(project);
      }
      assert.equal(await result, "");
      controller.roomAnswered();
      assert.equal(generated, false);
      assert.equal(ui.roomGeneration, null);
      assert.equal(project.model.capture().read("logic:2"), undefined);
    }
    const stored = (await loadAuthoredGame(projectId))!;
    const savedRoom = openContainer(new Map(Object.entries(stored.files))).getResource("logic", 2);
    if (outcome === "opened") assert.deepEqual(savedRoom, logic);
    else assert.equal(savedRoom, null);
    await clearCachedGame(projectId);
  });
}

test("handleRoomAuthoring shows recovery and sets needsConfig when credentials are missing", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("imported-no-creds-proj");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Imported Game No Creds",
    provider: "openai",
    model: "gpt-4o",
    files,
    words: [],
    roomGeneration: true,
    imported: true,
  });

  const bootedGame: BootedGame = {
    installed: false,
    projectId,
    title: "Imported Game No Creds",
    revision: testRevision("rev-1"),
    files,
    words: [],
  };

  const powerUp = createMockPowerUp();
  let agentCalled = false;
  const mockAgent = {
    handle: async () => {
      agentCalled = true;
      return "Room created";
    },
  };

  const activeConfig: LlmConfig = {
    provider: "openai",
    apiKey: "", // empty API key
    model: "gpt-4o",
  };

  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => bootedGame,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => activeConfig,
  });

  const pendingRoom = controller.handleRoomAuthoring(
    { op: "room", context: { room: 2 } },
    mockAgent,
    () => {},
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.stopRoomGeneration();
  assert.equal(await pendingRoom, "");

  assert.equal(agentCalled, false);
  assert.equal(powerUp.needsConfig, true);
  assert.equal(controller.getSession(), null);

  await clearCachedGame(projectId);
});

test("a room lives in this page only from its first request until it is saved, discarded or refused", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("room-in-this-tab");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Room in this tab",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    roomGeneration: true,
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Room in this tab",
    revision: await gameRevision(files),
    files,
    words: [],
  };
  const state = {
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
    roomGeneration: null as { room: number; busy: boolean; error: string } | null,
  };
  const replied = Promise.withResolvers<void>();
  const controller = useAuthoringController({
    state,
    getWorker: () => null,
    query: async () => assert.fail("query should not be called"),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
  });
  assert.equal(controller.unsavedRoom(), null);

  // The hero walks into it. The room that failed waits for Retry or Discard.
  const agent = {
    async handle(): Promise<string> {
      await replied.promise;
      throw new Error("The reply was cut off.");
    },
  };
  const walked = controller.handleRoomAuthoring(
    { op: "room", context: { room: 2 } },
    agent,
    () => {},
  );
  assert.equal(controller.unsavedRoom(), "building");
  replied.resolve();
  await waitUntil(() => !!state.roomGeneration?.error, "the room never waited for the player");
  assert.equal(controller.unsavedRoom(), "waiting");
  controller.stopRoomGeneration();
  await walked;
  assert.equal(controller.unsavedRoom(), null);
  await clearCachedGame(projectId);
});

test("handleRoomAuthoring stops without authoring when roomGeneration is false", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("imported-public-proj");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Public Imported Game",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    roomGeneration: false,
    imported: true,
  });

  const bootedGame: BootedGame = {
    installed: false,
    projectId,
    title: "Public Imported Game",
    revision: testRevision("rev-1"),
    files,
    words: [],
  };

  const powerUp = createMockPowerUp();
  const mockAgent = {
    handle: async () => "Room created",
  };

  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => bootedGame,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
  });

  const pendingRoom = controller.handleRoomAuthoring(
    { op: "room", context: { room: 2 } },
    mockAgent,
    () => {},
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.stopRoomGeneration();
  assert.equal(await pendingRoom, "");

  assert.equal(powerUp.needsConfig, true);
  assert.equal(controller.getSession(), null);

  await clearCachedGame(projectId);
});

test("reference capacity refuses room and character attachments without discarding art", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("reference-capacity");
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Art",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Art",
    revision: testRevision("rev-1"),
    files,
    words: [],
  };
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });
  const decoded = {
    width: 1,
    height: 1,
    rgba: Uint8Array.of(1, 2, 3, 255),
    bytes: Uint8Array.of(1),
    mime: "image/png" as const,
  };
  for (let i = 0; i < 16; i++) await controller.attachRoomReference(decoded, 1, `image ${i}`);
  await assert.rejects(
    controller.attachRoomReference(decoded, 1, "seventeenth"),
    /16 references.*remove/i,
  );
  // Capacity is checked before attempting an invalid conversion.
  await assert.rejects(
    controller.attachCharacterReference([], { poses: 3 }, 0, "seventeenth"),
    /16 references.*remove/i,
  );
  assert.equal((await controller.listReferences()).length, 16);
  assert.equal((await controller.listReferences())[15]?.brief, "image 15");
  controller.resetSession();
  await clearCachedGame(projectId);
});

/** A stored project, its open session and a controller that attaches art to it. */
async function openReferenceProject(
  t: { after: (fn: () => void) => void },
  name: string,
  write?: Parameters<typeof openProjectSession>[0]["write"],
) {
  const projectId = testProjectId(name);
  // Registered before the storage mock, so cleanup runs while it is installed.
  t.after(() => clearCachedGame(projectId));
  installLocalStorageMock(t);
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Art",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Art",
    revision: await gameRevision(files),
    files,
    words: [],
    authoredGame: (await loadAuthoredGame(projectId))!,
    historyLifetime: await readHistoryLifetime(projectId),
  };
  const project = openProjectSession({
    data: game.authoredGame!,
    lifetime: (await readHistoryLifetime(projectId))!,
    admission: {
      runToken: `${name}-run`,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
    saved(data) {
      game.authoredGame = { ...game.authoredGame!, ...data };
      advanceAuthoring(game, data.authoringState, data.workspace);
    },
    ...(write ? { write } : {}),
  });
  t.after(() => project.dispose());
  assert.equal(await project.ready, true);
  const powerUp = createMockPowerUp();
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    getProjectSession: () => project,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });
  return { projectId, project, controller, powerUp };
}

const referenceImage = {
  width: 1,
  height: 1,
  rgba: Uint8Array.of(1, 2, 3, 255),
  bytes: Uint8Array.of(1),
  mime: "image/png" as const,
};

test("reference attachments save through the open project session and keep its later edits writable", async (t) => {
  const { readProjectSaveRecoveries } = await import("../src/project/projectSaveJournal.ts");
  const { projectId, project, controller } = await openReferenceProject(t, "reference-session");
  const commits = project.history.capture().commits.length;
  const kept = await controller.attachRoomReference(referenceImage, 1, "harbour");
  const dropped = await controller.attachRoomReference(referenceImage, 2, "forest");
  await controller.detachReference(dropped.id);
  assert.equal(project.history.capture().commits.length, commits, "art stays out of History");
  // A project edit after the attachments still saves: the session owns the record.
  await project.submit({
    proposal: project.model.propose(project.model.capture(), "Note", [
      { key: "notes", content: "after the art" },
    ]),
    origin: "logic",
    label: "Note",
    author: "creator",
  });
  await project.flush();
  await project.undo();
  await project.flush();
  assert.equal(project.saveStatus().state, "saved");
  assert.equal(project.model.capture().read("notes"), undefined);
  assert.deepEqual(readProjectSaveRecoveries(localStorage, projectId), []);
  const stored = (await loadAuthoredGame(projectId))!;
  assert.deepEqual(
    stored.references?.map((reference) => reference.id),
    [kept.id],
  );
  assert.deepEqual(
    (await controller.listReferences()).map((reference) => reference.id),
    [kept.id],
  );
});

test("a rejected reference save takes the attachment back out before Retry", async (t) => {
  let reject = false;
  const { projectId, project, controller } = await openReferenceProject(
    t,
    "reference-rejected",
    async (request) => {
      if (reject) throw new Error("QuotaExceededError");
      return (await commitProject(request)).receipt;
    },
  );
  const kept = await controller.attachRoomReference(referenceImage, 1, "harbour");
  reject = true;
  await assert.rejects(
    controller.attachRoomReference(referenceImage, 2, "forest"),
    /Browser storage could not save the reference\. Try again/,
  );
  await assert.rejects(controller.detachReference(kept.id), /could not save the reference/);
  assert.equal(project.saveStatus().state, "failed");
  reject = false;
  await project.retry();
  assert.equal(project.saveStatus().state, "saved");
  assert.deepEqual(
    (await loadAuthoredGame(projectId))!.references?.map((reference) => reference.id),
    [kept.id],
  );
  const again = await controller.attachRoomReference(referenceImage, 2, "forest");
  assert.deepEqual(
    (await controller.listReferences()).map((reference) => reference.id),
    [kept.id, again.id],
  );
});

test("a reference attached after another tab saved the project refuses like other edits", async (t) => {
  const { projectId, project, controller } = await openReferenceProject(t, "reference-other-tab");
  // Another tab's attachment moves the stored generation past this session.
  assert.equal(await updateAuthoredReferences(projectId, []), true);
  await assert.rejects(
    controller.attachRoomReference(referenceImage, 1, "harbour"),
    /Changed in another tab/,
  );
  assert.equal(project.saveStatus().state, "conflict");
  assert.deepEqual((await loadAuthoredGame(projectId))!.references, []);
});

const STALE_TURN_MESSAGE =
  "The game was changed elsewhere while the agent worked, so nothing was applied. Reload the game, then ask again.";

/** A game in Play without an open project, whose browser storage can refuse to save a room. */
async function gameWithRefusingStorage(t: TestContext, name: string) {
  installLocalStorageMock(t);
  const projectId = testProjectId(`room-refused-${name}`);
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Map room",
    provider: "stub",
    model: "test-model",
    files,
    words: [],
    roomGeneration: true,
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Map room",
    revision: await gameRevision(files),
    files,
    words: [],
  };
  const ui = {
    roomGeneration: null as RoomGenerationUiState | null,
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const running = openContainer(new Map(Object.entries(files)));
  let project: ProjectSession | null = null;
  let gaveUp = false;
  const worker = { postMessage() {} } as unknown as Worker;
  const controller = useAuthoringController({
    state: ui,
    getWorker: () => worker,
    query: async <T>(type: string) =>
      (type === "exportFiles"
        ? Object.fromEntries(running.files)
        : type === "state"
          ? { room: 1 }
          : []) as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => mockConfig,
    getProjectSession: () => project,
    gaveProjectUp: () => gaveUp,
  });
  const author = await controller.getOrCreateSession(game, mockConfig);
  const handle = author.handle.bind(author);
  let asked = 0;
  author.handle = (...args) => {
    asked++;
    return handle(...args);
  };
  const storageRefuses = (refuses: boolean) => {
    if (refuses)
      records.set = () => {
        throw new DOMException("Full storage", "QuotaExceededError");
      };
    else Reflect.deleteProperty(records, "set");
  };
  t.after(() => storageRefuses(false));
  const waits = async () => {
    await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
    assert.equal(
      ui.roomGeneration?.error,
      "Browser storage could not save the room. Retry or discard.",
    );
    assert.equal(controller.unsavedRoom(), "waiting");
    // Neither the game nor the plan the map edits holds a room that is not saved.
    assert.equal(running.getResource("logic", 2), null);
    assert.equal(author.state.container.getResource("logic", 2), null);
  };
  return {
    projectId,
    running,
    controller,
    author,
    ui,
    storageRefuses,
    waits,
    game: () => game,
    asked: () => asked,
    /** The game puts the room of an answer in, and says so. */
    takeRoom(answer: string) {
      const { resources } = JSON.parse(answer) as {
        resources: { kind: "logic" | "picture"; num: number; data: number[] }[];
      };
      for (const { kind, num, data } of resources)
        running.putResource(kind, num, Uint8Array.from(data));
      controller.roomAnswered();
    },
    /** Another tab takes the project over, and this one lets its Agent go. */
    giveUp() {
      gaveUp = true;
      controller.resetSession();
    },
    openProject: async () => {
      project = openProjectSession({
        data: (await loadAuthoredGame(projectId))!,
        lifetime: (await readHistoryLifetime(projectId))!,
        admission: { runToken: "opened", admit: async () => assert.fail("nothing to admit") },
      });
      await project.ready;
      return project;
    },
  };
}

for (const kind of ["walked", "World map"] as const)
  test(`a finished ${kind} room that clashes with an open project waits, and Discard leaves nothing of it`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`room-clash-${kind.replace(" ", "-").toLowerCase()}`);
    const files = Object.fromEntries(createStarterProject("starter").files());
    await saveAuthoredGame(projectId, {
      title: "Clash",
      files,
      words: [],
      roomGeneration: true,
      workspace: PLANNED,
    });
    const committed = {
      status: "committed" as const,
      expected: null,
      current: null,
      patchGeneration: 1,
    };
    const project = openProjectSession({
      data: (await loadAuthoredGame(projectId))!,
      lifetime: (await readHistoryLifetime(projectId))!,
      admission: { runToken: "clash", admit: async () => committed },
    });
    t.after(() => project.dispose());
    await project.ready;
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Clash",
      revision: await gameRevision(files),
      files,
      words: [],
    };
    const ui = {
      roomGeneration: null as RoomGenerationUiState | null,
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    };
    const controller = useAuthoringController({
      state: ui,
      getProjectSession: () => project,
      getWorker: () => null,
      query: async <T>(type: string) => (type === "state" ? { room: 1 } : []) as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      configForGame: (_p, config) => config,
      getLlmConfig: () => mockConfig,
    });
    t.after(() => controller.resetSession());
    const author = await controller.getOrCreateSession(game, mockConfig);
    const handle = author.handle.bind(author);
    let asked = 0;
    // The creator makes room 2 while the model writes it.
    author.handle = async (request, beforeAdopt) => {
      asked++;
      await project.submit({
        proposal: project.model.propose(project.model.capture(), "Mine", [
          { key: "logic:2", content: "return;\n" },
          { key: "picture:2", content: "end\n" },
        ]),
        label: "Mine",
        origin: "guided",
        author: "creator",
      });
      const response = await handle(request, beforeAdopt);
      const { authoring } = author.state;
      const plan = { title: "Hall", description: "The room's own plan.", exits: {} };
      const rooms = { ...authoring.world.rooms, 2: plan };
      author.state.authoring = { ...authoring, world: { ...authoring.world, rooms } };
      return response;
    };
    const built =
      kind === "walked"
        ? controller.handleRoomAuthoring(
            { op: "room", context: { room: 2, from: 1 } },
            author,
            () => {},
          )
        : controller.buildRoomFromMap(2, 1);
    await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
    const waiting = ui.roomGeneration!;
    const says =
      "You and the room both changed LOGIC 2. Your version stays. Undo it and Retry, or discard.";
    assert.equal(waiting.error, says);
    const mine = project.model.capture().documentId;
    waiting.error = "";
    controller.retryRoomGeneration();
    await waitUntil(() => !!waiting.error, "Retry never came back");
    assert.equal(waiting.error, says);
    controller.stopRoomGeneration();
    assert.equal((await built) ?? "", "", "the game at the door gets no room");
    assert.equal(asked, 1, "Retry never asks the model again");
    assert.equal(controller.unsavedRoom(), null);
    assert.equal(project.model.capture().documentId, mine, "the creator's version stays");
    assert.equal(author.state.container.getResource("logic", 2), null);
    const { rooms } = author.state.authoring.world;
    assert.deepEqual(rooms, projectPlan(project.model.capture()).rooms, "nor is it in the plan");
    await clearCachedGame(projectId);
  });

for (const end of ["the second try", "Retry", "Discard"] as const)
  test(`a room that the game has already waits when the project cannot take it, until ${end}`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`answered-room-${end.replaceAll(" ", "-").toLowerCase()}`);
    const files = Object.fromEntries(createStarterProject("starter").files());
    await saveAuthoredGame(projectId, { title: "Door", files, words: [], roomGeneration: true });
    const silent = end === "the second try" ? 1 : 2;
    let tries = 0;
    const project = openProjectSession({
      data: (await loadAuthoredGame(projectId))!,
      lifetime: (await readHistoryLifetime(projectId))!,
      admission: {
        runToken: "door",
        admit: async () => assert.fail("the game has the room already"),
        admitPreparedRoom: async () => {
          if (++tries <= silent) throw new WorkerQueryTimeoutError(1, "previewUpdate");
          return { status: "committed", expected: null, current: null, patchGeneration: 1 };
        },
      },
    });
    t.after(() => project.dispose());
    await project.ready;
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Door",
      revision: await gameRevision(files),
      files,
      words: [],
    };
    const ui = reactive({
      roomGeneration: null as RoomGenerationUiState | null,
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      entryProblem: "",
    });
    const holds = new Set<string>();
    const controller = useAuthoringController({
      state: ui,
      getProjectSession: () => project,
      getWorker: () => null,
      query: async <T>() => [] as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: (owner) => holds.add(owner),
      resumeEngine: (owner) => holds.delete(owner),
      getBootedGame: () => game,
      flushAutosave: async () => {},
      configForGame: (_p, config) => config,
      getLlmConfig: () => mockConfig,
    });
    t.after(() => controller.resetSession());
    const author = await controller.getOrCreateSession(game, mockConfig);
    let asked = 0;
    const handle = author.handle.bind(author);
    author.handle = async (request, beforeAdopt) => {
      asked++;
      return handle(request, beforeAdopt);
    };
    const request = { op: "room", context: { room: 2, from: 1 } } as const;
    assert.ok(await controller.handleRoomAuthoring(request, author, () => {}));
    controller.roomAnswered();
    const inProject = () => project.model.capture().read("logic:2") !== undefined;
    const inSession = () => author.state.container.getResource("logic", 2) !== null;
    if (end !== "the second try") {
      await waitUntil(() => !!ui.roomGeneration?.error, "the room never waited");
      assert.equal(ui.roomGeneration!.error, "The game did not answer. Retry or discard.");
      assert.equal(controller.unsavedRoom(), "waiting");
      assert.equal(holds.size, 1, "the game stands still under the card");
      assert.equal(inProject(), false);
      assert.equal(inSession(), false, "the Agent is not ahead of the project");
      if (end === "Retry") controller.retryRoomGeneration();
      else controller.stopRoomGeneration();
    }
    await waitUntil(() => controller.unsavedRoom() === null, "the room never settled");
    assert.equal(ui.roomGeneration, null);
    assert.equal(holds.size, 0);
    assert.equal(asked, 1, "nothing asks the model again");
    assert.equal(inProject(), end !== "Discard");
    assert.equal(inSession(), end !== "Discard");
    assert.equal(
      ui.entryProblem,
      end === "Discard"
        ? "The new room is in this game but not saved. Open the game again to play without it."
        : "",
    );
    await clearCachedGame(projectId);
  });

test("the World map builds no room while the hero's room is made or waits, and that room keeps its card", async (t) => {
  const { projectId, controller, author, ui, storageRefuses, waits, asked } =
    await gameWithRefusingStorage(t, "map-beside-door");
  const finish = Promise.withResolvers<void>();
  const handle = author.handle;
  author.handle = (request, beforeAdopt) =>
    handle(request, async () => {
      await finish.promise;
      await beforeAdopt?.();
    });
  storageRefuses(true);
  const walked = controller.handleRoomAuthoring(
    { op: "room", context: { room: 2, from: 1 } },
    author,
    () => {},
  );
  const refusesMap = () =>
    assert.rejects(controller.buildRoomFromMap(3, 1), {
      message: "Wait for the current agent task to finish.",
    });
  await waitUntil(() => asked() === 1, "the room at the door never started");
  await refusesMap();
  assert.equal(ui.roomGeneration?.room, 2);
  assert.equal(ui.roomGeneration?.busy, true);
  assert.equal(controller.unsavedRoom(), "building");

  finish.resolve();
  await waits();
  await refusesMap();
  await waits();
  assert.equal(ui.roomGeneration?.room, 2, "the card stays with the room that waits");
  storageRefuses(false);
  controller.retryRoomGeneration();
  assert.ok(await walked, "Retry lets the hero in");
  assert.equal(asked(), 1, "nothing was spent on the other room");
  controller.stopRoomGeneration();
  await clearCachedGame(projectId);
});

test("the World map builds no room without an open project, and asks the model nothing", async (t) => {
  const { projectId, controller, asked } = await gameWithRefusingStorage(t, "map-no-project");
  await assert.rejects(controller.buildRoomFromMap(2, 1), {
    message: "Open Create to build a room from the map.",
  });
  assert.equal(asked(), 0);
  assert.equal(controller.unsavedRoom(), null);
  await clearCachedGame(projectId);
});

/** A game with its project open, as Create has it. Its browser storage can refuse to save. */
async function openProjectWithRefusingStorage(
  t: TestContext,
  name: string,
  {
    reenter,
    source = "own",
    rooms,
    roomGeneration = true,
    config = mockConfig,
  }: {
    reenter?: Parameters<typeof openProjectSession>[0]["admission"]["reenter"];
    source?: "own" | "catalog";
    rooms?: Record<string, { title: string; description: string; exits: Record<string, number> }>;
    roomGeneration?: boolean;
    config?: LlmConfig;
  } = {},
) {
  const projectId = testProjectId(`open-project-${name}`);
  // Registered before the storage mock, so cleanup runs while it is installed.
  t.after(() => clearCachedGame(projectId));
  installLocalStorageMock(t);
  const files = Object.fromEntries(createStarterProject("starter").files());
  const revision = await gameRevision(files);
  await saveAuthoredGame(projectId, {
    title: "Open",
    files,
    words: [],
    roomGeneration,
    workspace: rooms ? writeProjectWorkspace({ world: JSON.stringify({ rooms }) }) : PLANNED,
    ...(source === "own"
      ? {}
      : {
          library: {
            version: 1,
            revision,
            source,
            validation: { status: "ready", message: "Ready" },
          },
        }),
  });
  let game: BootedGame = {
    installed: false,
    projectId,
    title: "Open",
    revision,
    files,
    words: [],
    authoredGame: (await loadAuthoredGame(projectId))!,
    historyLifetime: await readHistoryLifetime(projectId),
  };
  const committed = {
    status: "committed" as const,
    expected: null,
    current: null,
    patchGeneration: 1,
  };
  let answer: "committed" | "deferred" | "restartRequired" | "silent" = "committed";
  const ui = reactive({
    roomGeneration: null as RoomGenerationUiState | null,
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  });
  let held: Promise<void> | undefined;
  const project = openProjectSession({
    data: game.authoredGame!,
    lifetime: game.historyLifetime!,
    // The engine closes the project of a game that is behind its storage.
    current: () => !game.removed && !game.behindStorage,
    admission: {
      runToken: name,
      admit: async () => {
        await held;
        if (answer === "silent") throw new WorkerQueryTimeoutError(1, "previewUpdate");
        return { ...committed, status: answer, roomReentry: true as const };
      },
      ...(reenter ? { reenter } : {}),
    },
    publish(snapshot, data, outcome, nativeInstalled) {
      // Only what the running game confirmed moves it.
      if (!nativeInstalled && !["committed", "unchanged"].includes(outcome?.status ?? "")) return;
      game.files = data.files;
      game.revision = snapshot.lastAdmissibleBuild!.identity.revision;
    },
    // The first save of a built-in game makes the creator's own copy.
    forked(data, historyLifetime) {
      game = { ...game, projectId: data.projectId, title: data.title, historyLifetime };
    },
    saved: (data) => advanceAuthoring(game, data.authoringState, data.workspace),
  });
  t.after(() => project.dispose());
  assert.equal(await project.ready, true);
  let told = 0;
  let gameAsked: () => Promise<void> = async () => {};
  const holds = new Set<string>();
  const logged: string[] = [];
  const controller = useAuthoringController({
    state: ui,
    getProjectSession: () => project,
    getWorker: () => null,
    query: async <T>(type: string) => {
      await gameAsked();
      return (type === "state" ? { room: 1 } : []) as T;
    },
    logAgent: (_kind, text) => void logged.push(text),
    readFrames: async () => [],
    pauseEngine: (owner) => holds.add(owner),
    resumeEngine: (owner) => holds.delete(owner),
    getBootedGame: () => game,
    flushAutosave: async () => {},
    onBehindStorage: () => told++,
    configForGame: (_p, config) => config,
    getLlmConfig: () => config,
  });
  t.after(() => controller.resetSession());
  const author = await controller.getOrCreateSession(game, config);
  const handle = author.handle.bind(author);
  let asked = 0;
  let request: Record<string, unknown> = {};
  let duringTurn: () => Promise<void> = async () => {};
  author.handle = async (...args) => {
    asked++;
    request = args[0].context;
    await duringTurn();
    return handle(...args);
  };
  t.after(() => Reflect.deleteProperty(records, "set"));
  return {
    project,
    controller,
    author,
    ui,
    holds,
    game: () => game,
    asked: () => asked,
    request: () => request,
    /** A map build waits for the changes before it. */
    buildWaits: () =>
      waitUntil(
        () => logged.some((line) => line.startsWith("[Map build] waits")),
        "the build never waited",
      ),
    gameHolds: (until: Promise<void>) => (held = until),
    /** Runs while the game answers a question. */
    whenGameAsked: (run: typeof gameAsked) => (gameAsked = run),
    plan: () => projectPlan(project.model.capture()).rooms,
    editPlan: (edit: (rooms: ReturnType<typeof projectPlan>["rooms"]) => void) =>
      project.editPlan("Updated plan", (current) => {
        const plan = projectPlan(current);
        edit(plan.rooms);
        return JSON.stringify(plan);
      }),
    toldToReload: () => told,
    duringTurn: (run: typeof duringTurn) => (duringTurn = run),
    storageRefuses(refuses: boolean) {
      if (refuses)
        records.set = () => {
          throw new DOMException("Full storage", "QuotaExceededError");
        };
      else Reflect.deleteProperty(records, "set");
    },
    projectId: () => game.projectId!,
    gameAnswers: (status: typeof answer) => (answer = status),
    update: (logic: number) =>
      project.submit({
        proposal: project.model.propose(project.model.capture(), "Mine", [
          { key: `logic:${logic}`, content: "return;\n" },
        ]),
        label: "Mine",
        origin: "logic",
        author: "creator",
      }),
    walkInto: (room: number) =>
      controller.handleRoomAuthoring({ op: "room", context: { room, from: 1 } }, author, () => {}),
    async stored(logic: number) {
      const files = new Map(Object.entries((await loadAuthoredGame(game.projectId!))!.files));
      return openContainer(files).getResource("logic", logic) !== null;
    },
  };
}

for (const kind of ["walked", "World map"] as const) {
  const slug = kind.replace(" ", "-").toLowerCase();
  test(`a ${kind} room asks the model nothing while storage refuses an earlier room, and Retry still saves that one`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `refused-${slug}`);
    const { project, controller, ui, asked, storageRefuses, stored, walkInto } = open;
    storageRefuses(true);
    await assert.rejects(controller.buildRoomFromMap(2, 1), /Could not save\. Retry/);
    assert.equal(asked(), 1);

    let answer: Promise<string> | undefined;
    if (kind === "walked") {
      answer = walkInto(3);
      await waitUntil(() => !!ui.roomGeneration?.error, "the room at the door never waited");
      assert.equal(ui.roomGeneration!.error, "Could not save. Retry");
    } else await assert.rejects(controller.buildRoomFromMap(3, 1), /Could not save\. Retry/);
    assert.equal(asked(), 1, "nothing is spent on a room that storage may refuse too");
    assert.equal(project.closed, false, "the project stays open");
    assert.equal(project.saveStatus().state, "failed", "the bar still offers Retry");

    storageRefuses(false);
    await project.retry();
    assert.ok(await stored(2), "Retry saves the earlier room");
    if (kind === "walked") {
      controller.retryRoomGeneration();
      assert.ok(await answer, "the door gets its room");
      controller.roomAnswered();
      await waitUntil(() => controller.unsavedRoom() === null, "the room never settled");
    } else await controller.buildRoomFromMap(3, 1);
    assert.equal(asked(), 2);
    assert.ok(await stored(3));
  });

  test(`a ${kind} room waits for an Update that is still saving, and both stay`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `saving-${slug}`);
    const { project, controller, asked, stored, update, walkInto } = open;
    await update(9);
    assert.equal(project.saveStatus().state, "pending");
    if (kind === "walked") {
      assert.ok(await walkInto(2));
      controller.roomAnswered();
      await waitUntil(() => controller.unsavedRoom() === null, "the room never settled");
    } else await controller.buildRoomFromMap(2, 1);
    assert.equal(project.closed, false);
    assert.equal(asked(), 1);
    assert.ok((await stored(9)) && (await stored(2)));
  });
}

for (const source of ["own", "catalog"] as const)
  test(`a World map room that storage refuses is in the game, and Undo takes it out (${source} game)`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `map-refused-${source}`, { source });
    const { project, controller, author, ui, holds, game, asked, storageRefuses, stored } = open;
    const first = open.projectId();
    const inGame = () =>
      openContainer(new Map(Object.entries(game().files!))).getResource("logic", 2) !== null;
    const refused = async () => {
      storageRefuses(true);
      await assert.rejects(controller.buildRoomFromMap(2, 1), /Could not save\. Retry/);
      assert.equal(project.saveStatus().message, "Could not save. Retry");
      assert.ok(inGame());
      assert.ok(author.state.container.getResource("logic", 2), "the Agent knows the room");
      assert.equal(ui.roomGeneration, null, "it has no card, so nothing to discard");
      assert.equal(controller.unsavedRoom(), null, "it no longer keeps the player here");
      assert.equal(holds.size, 0);
    };
    await refused();
    assert.equal(asked(), 1);
    await project.undo();
    assert.equal(inGame(), false);
    storageRefuses(false);
    await project.retry();
    assert.equal(await stored(2), false);

    await refused();
    assert.equal(asked(), 2);
    storageRefuses(false);
    await project.retry();
    assert.ok(await stored(2));
    assert.equal(asked(), 2, "Retry saves the finished room and never asks the model again");
    assert.equal(open.projectId() === first, source === "own", "a built-in game becomes a copy");
    await clearCachedGame(open.projectId());
  });

for (const end of ["Retry", "Discard"] as const)
  test(`a World map room waits while the game does not answer, until ${end}`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `map-silent-${end.toLowerCase()}`);
    const { project, controller, author, ui, holds, asked, stored } = open;
    const before = project.model.capture().documentId;
    open.gameAnswers("silent");
    const built = controller.buildRoomFromMap(2, 1);
    await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
    assert.equal(ui.roomGeneration!.error, "The game did not answer. Retry or discard.");
    assert.equal(controller.unsavedRoom(), "waiting");
    assert.deepEqual([...holds], ["mapBuild"], "the game stands still");
    assert.equal(project.model.capture().documentId, before);
    assert.equal(author.state.container.getResource("logic", 2), null);
    open.gameAnswers("committed");
    if (end === "Retry") controller.retryRoomGeneration();
    else controller.stopRoomGeneration();
    await built;
    assert.equal(asked(), 1, "nothing asks the model again");
    assert.equal(controller.unsavedRoom(), null);
    assert.equal(holds.size, 0);
    assert.equal(await stored(2), end === "Retry");
    // Exit keeps what the model was paid for in the game's chats, also without the room.
    const agent = (await controller.getConversationAgent())!;
    const mine = agent.newChat("My chat");
    await controller.saveConversationOnExit(open.game(), author);
    const { chats } = (await loadAuthoredGame(open.projectId()))!;
    assert.equal(chats?.chats.filter(({ id }) => id.startsWith("room-task-")).length, 1);
    assert.equal(chats?.active, mine.id);
  });

for (const settings of ["kept", "changed while the room waited"])
  test(`Exit leaves a deleted World map chat out of the game, AI settings ${settings}`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `delete-map-chat-${settings.length}`);
    const { project, controller, ui } = open;
    if (settings !== "kept") open.gameAnswers("silent");
    const built = controller.buildRoomFromMap(2, 1);
    if (settings !== "kept") {
      await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
      await controller.updateAiConfig({ ...mockConfig, model: "second-model" });
      open.gameAnswers("committed");
      controller.retryRoomGeneration();
    }
    await built;
    const agent = (await controller.getConversationAgent())!;
    const room = agent.chats().find(({ background }) => background);
    assert.ok(room);
    agent.deleteChat(room.id);
    await waitUntil(() => !project.chats().chats.some(({ id }) => id === room.id), "chat deleted");
    await project.flush();
    await controller.saveConversationOnExit(open.game(), controller.getSession()!);
    const saved = (await loadAuthoredGame(open.projectId()))!;
    assert.ok(!saved.chats!.chats.some(({ id }) => id === room.id));
  });

for (const end of ["stop", "failure", "discard"] as const)
  test(`Exit keeps just the chat of an unfinished room at the door after ${end}`, async (t) => {
    const { controller, game, author, projectId, storageRefuses, ui, waits } =
      await gameWithRefusingStorage(t, end);
    const before = (await loadAuthoredGame(projectId))!;
    const handle = author.handle.bind(author);
    if (end === "discard") storageRefuses(true);
    else
      author.handle = (req) =>
        handle(req, async () => {
          if (end === "stop") controller.stopRoomGeneration();
          throw new Error("Room cancelled");
        });
    const answer = controller.handleRoomAuthoring(
      { op: "room", context: { room: 2, from: 1 } },
      author,
      () => {},
    );
    if (end !== "stop") {
      if (end === "discard") await waits();
      else await waitUntil(() => !!ui.roomGeneration?.error, "the failed room never waited");
      controller.stopRoomGeneration();
    }
    assert.equal(await answer, "");
    const exit = () => controller.saveConversationOnExit(game(), author);
    if (end === "discard") {
      await assert.rejects(exit(), /could not save.*conversation/i);
      storageRefuses(false);
    }
    await exit();
    const saved = (await loadAuthoredGame(projectId))!;
    assert.deepEqual(
      saved.chats?.chats.map((chat) => chat.title),
      ["Built room 2"],
    );
    assert.deepEqual(saved.files, before.files);
    assert.equal(saved.authoringState?.["sources"], undefined);
    await exit();
    assert.equal((await loadAuthoredGame(projectId))!.generation, saved.generation);
  });

test("Exit retries refused AI settings once and leaves the game's sources alone", async (t) => {
  const { controller, game, projectId, storageRefuses } = await gameWithRefusingStorage(
    t,
    "settings",
  );
  storageRefuses(true);
  await controller.updateAiConfig({ ...mockConfig, model: "next-model" });
  storageRefuses(false);
  const exit = () => controller.saveConversationOnExit(game(), controller.getSession()!);
  await exit();
  const saved = (await loadAuthoredGame(projectId))!;
  assert.equal(saved.model, "next-model");
  assert.equal(saved.authoringState?.["sources"], undefined);
  await exit();
  assert.equal((await loadAuthoredGame(projectId))!.generation, saved.generation);
});

/** Another tab chats with the Agent about the same game. */
async function chatInAnotherTab(projectId: ProjectId) {
  const stored = (await loadAuthoredGame(projectId))!;
  const chat = [{ role: "user" as const, text: "From the other tab" }];
  const update = { provider: "stub" as const, model: "other-model", transcript: [], chat };
  assert.equal(await updateProjectConversation(projectId, update, generationOf(stored)), true);
  return (await loadAuthoredGame(projectId))!;
}

for (const write of ["a room that Retry saves", "earlier AI settings"] as const)
  test(`the newest AI settings stay when they are saved beside ${write}`, async (t) => {
    const slug = `newest-${write.length}`;
    const { controller, projectId, storageRefuses, waits, author, takeRoom } =
      await gameWithRefusingStorage(t, slug);
    let built: Promise<string> | undefined;
    if (write === "a room that Retry saves") {
      storageRefuses(true);
      const request = { op: "room" as const, context: { room: 2, from: 1 } };
      built = controller.handleRoomAuthoring(request, author, () => {});
      await waits();
      storageRefuses(false);
    }
    // The first write loses its race, and tries once more after the newest settings are saved.
    const newest = { ...mockConfig, model: "newest" };
    const older = built ? "test-model" : "older";
    let settings: Promise<void> | undefined;
    if (built)
      records.get = (key) => {
        Reflect.deleteProperty(records, "get");
        settings = controller.updateAiConfig(newest);
        return records.get(key);
      };
    records.set = (key, value) => {
      const lost = key === projectId && (value as { model?: string }).model === older;
      if (lost) Reflect.deleteProperty(records, "set");
      if (lost) throw new DOMException("Lost the race", "AbortError");
      return Map.prototype.set.call(records, key, value) as typeof records;
    };
    if (built) controller.retryRoomGeneration();
    else {
      const first = controller.updateAiConfig({ ...mockConfig, model: older });
      settings = Promise.all([first, controller.updateAiConfig(newest)]).then(() => {});
    }
    if (built) takeRoom(await built);
    await settings;
    assert.equal((await loadAuthoredGame(projectId))!.model, "newest");
  });

test("a game that another tab changed can be left, and its newer chat stays", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "conflict-exit");
  const { project, controller, author } = open;
  const theirs = await chatInAnotherTab(open.projectId());
  await project.saveChats((chats) => chats);
  await assert.rejects(project.flush());
  assert.equal(project.saveStatus().state, "conflict");
  await controller.saveConversationOnExit(open.game(), author);
  assert.deepEqual(await loadAuthoredGame(open.projectId()), theirs);
});

test("a game can be left when the chat of a discarded room is what meets another tab's change", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "conflict-room-chat");
  const { project, controller, author, ui } = open;
  open.gameAnswers("silent");
  const built = controller.buildRoomFromMap(2, 1);
  await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
  controller.stopRoomGeneration();
  await built;
  const theirs = await chatInAnotherTab(open.projectId());
  assert.equal(project.saveStatus().state, "saved", "nobody told this tab");
  await controller.saveConversationOnExit(open.game(), author);
  assert.equal(project.saveStatus().state, "conflict");
  assert.deepEqual(await loadAuthoredGame(open.projectId()), theirs);
});

test("AI settings changed in a tab that gave its game up leave the game to the other tab", async (t) => {
  const { controller, game, giveUp, projectId } = await gameWithRefusingStorage(t, "gave-up");
  giveUp();
  const theirs = await chatInAnotherTab(projectId);
  await controller.updateAiConfig({ ...mockConfig, model: "mine" });
  assert.equal(controller.getSession()!.getProviderContext().model, "mine");
  await controller.saveConversationOnExit(game(), controller.getSession()!);
  assert.deepEqual(await loadAuthoredGame(projectId), theirs);
});

test("Exit leaves the deleted chat of a room that the hero walked into out of the game", async (t) => {
  const open = await gameWithRefusingStorage(t, "delete-door-chat");
  const { projectId, controller, author } = open;
  const answer = await controller.handleRoomAuthoring(
    { op: "room", context: { room: 2, from: 1 } },
    author,
    () => {},
  );
  open.takeRoom(answer);
  const room = (await loadAuthoredGame(projectId))!.chats!.chats.find(
    ({ background }) => background,
  );
  assert.ok(room, "the room's chat is saved with it");
  // Opening the Agent opens the project.
  const project = await open.openProject();
  t.after(() => project.dispose());
  await project.saveChats((chats) => ({
    ...chats,
    chats: chats.chats.filter(({ id }) => id !== room.id),
  }));
  await project.flush();
  await controller.saveConversationOnExit(open.game(), author);
  const saved = (await loadAuthoredGame(projectId))!;
  assert.ok(!saved.chats!.chats.some(({ id }) => id === room.id));
});

test("the hero gets no new room while the World map builds one, and that one goes on", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "door-beside-map");
  const model = Promise.withResolvers<void>();
  open.duringTurn(() => model.promise);
  const built = open.controller.buildRoomFromMap(2, 1);
  await waitUntil(() => open.asked() === 1, "the room never started");
  assert.equal(open.controller.unsavedRoom(), "building");
  await assert.rejects(open.walkInto(3), {
    message: "Wait for the current agent task to finish.",
  });
  assert.equal(open.ui.roomGeneration?.room, 2);
  model.resolve();
  await built;
  assert.ok(await open.stored(2));
});

for (const [behind, status] of [
  ["waits for the door", "deferred"],
  ["needs a restart", "restartRequired"],
] as const)
  test(`the room at the door asks the model nothing while an Update ${behind}, and Undo lets it in`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `door-${status.toLowerCase()}`);
    const { project, controller, ui, asked, stored } = open;
    open.gameAnswers(status);
    await open.update(9);
    await project.flush();
    // The game goes on with the bytes it has, so the project could never save a room for others.
    const answer = open.walkInto(2);
    const says = "The game does not have your last change yet. Undo it and Retry, or discard.";
    await waitUntil(() => !!ui.roomGeneration?.error, "the room at the door never waited");
    assert.equal(ui.roomGeneration!.error, says);
    assert.equal(asked(), 0);
    assert.equal(project.closed, false);
    ui.roomGeneration!.error = "";
    controller.retryRoomGeneration();
    await waitUntil(() => !!ui.roomGeneration?.error, "Retry never came back");
    assert.equal(ui.roomGeneration!.error, says);
    assert.equal(asked(), 0);

    open.gameAnswers("committed");
    await project.undo();
    controller.retryRoomGeneration();
    assert.ok(await answer, "the door gets its room");
    controller.roomAnswered();
    await waitUntil(() => controller.unsavedRoom() === null, "the room never settled");
    assert.equal(asked(), 1);
    assert.ok(await stored(2), "the paid room is saved");
  });

test("a room at the door says at once that the game waits for a room restart", async (t) => {
  let through = false;
  // The worker takes no room restart while the game stands at the door.
  const open = await openProjectWithRefusingStorage(t, "reenter-at-door", {
    reenter: async () => ({
      status: through ? "committed" : "deferred",
      expected: null,
      current: null,
      patchGeneration: 1,
    }),
  });
  open.gameAnswers("restartRequired");
  await open.update(9);
  await open.project.flush();
  assert.equal(open.project.pendingRestart?.action, "reenter");
  const restarted = open.project.reenterRoom();
  const answer = open.walkInto(2);
  try {
    await waitUntil(() => !!open.ui.roomGeneration?.error, "the game at the door stands still");
    assert.equal(open.asked(), 0);
  } finally {
    through = true;
  }
  open.controller.stopRoomGeneration();
  assert.equal(await answer, "", "Discard lets the game go on");
  assert.equal((await restarted)?.status, "committed");
});

for (const kind of ["walked", "World map"] as const) {
  const slug = kind.replace(" ", "-").toLowerCase();
  test(`a ${kind} room asks the model nothing when another tab saved the project unheard`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `unheard-${slug}`);
    const files = (await loadAuthoredGame(open.projectId()))!.files;
    const moved = openContainer(new Map(Object.entries(files)));
    moved.putResource("logic", 9, assembleLogic("return;", { dictionary: new Map() }).payload);
    assert.ok(await updateAuthoredGameFiles(open.projectId(), Object.fromEntries(moved.files)));
    if (kind === "walked") assert.equal(await open.walkInto(2), "");
    else await assert.rejects(open.controller.buildRoomFromMap(2, 1), { code: "stale" });
    assert.equal(open.asked(), 0);
    assert.equal(open.toldToReload(), 1, "the tab says that the game changed elsewhere");
    assert.ok(await open.stored(9), "the other tab's change stays");
  });

  test(`a ${kind} room beside an Update pressed in the same moment first saves it`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `same-moment-${slug}`);
    const { project, controller, ui, asked, storageRefuses, stored } = open;
    storageRefuses(true);
    const updated = open.update(9);
    const answer = kind === "walked" ? open.walkInto(2) : controller.buildRoomFromMap(2, 1);
    if (kind === "walked")
      await waitUntil(() => !!ui.roomGeneration?.error, "the room at the door never waited");
    else await assert.rejects(answer, /Could not save\. Retry/);
    await updated;
    assert.equal(asked(), 0);
    assert.equal(project.closed, false, "this tab's own Update is no change elsewhere");
    storageRefuses(false);
    if (kind === "walked") {
      controller.retryRoomGeneration();
      assert.ok(await answer);
      controller.roomAnswered();
      await waitUntil(() => controller.unsavedRoom() === null, "the room never settled");
    } else await controller.buildRoomFromMap(2, 1);
    assert.equal(asked(), 1);
    assert.ok((await stored(9)) && (await stored(2)));
  });
}

for (const when of ["just before", "while the model writes"] as const)
  test(`the World map keeps its room when the first Update of a built-in game makes a copy ${when}`, async (t) => {
    const slug = when.replaceAll(" ", "-");
    const open = await openProjectWithRefusingStorage(t, `copy-${slug}`, { source: "catalog" });
    const builtIn = open.projectId();
    if (when === "just before") await open.update(9);
    else
      open.duringTurn(async () => {
        await open.update(9);
        await open.project.flush();
      });
    await open.controller.buildRoomFromMap(2, 1);
    assert.notEqual(open.projectId(), builtIn);
    assert.equal(open.project.closed, false, "a copy is no change elsewhere");
    assert.equal(open.toldToReload(), 0);
    assert.equal(open.asked(), 1);
    assert.ok((await open.stored(9)) && (await open.stored(2)));
    await clearCachedGame(open.projectId());
  });

test("an Update at any moment of a starting map room is saved, and is no change elsewhere", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "any-moment");
  for (let moment = 0; moment < 40; moment++) {
    // A save that is still under way may refuse the room, before anything is asked.
    const room = open.controller
      .buildRoomFromMap(moment + 2, 1)
      .catch((error: Error) => assert.match(error.message, /^Project save is pending/));
    for (let step = 0; step < moment; step++) await 0;
    await open.update(moment + 100);
    await room;
    assert.equal(open.project.closed, false, `the project closed, ${moment} steps in`);
    await open.project.flush();
    assert.ok(await open.stored(moment + 100), `the Update is lost, ${moment} steps in`);
  }
  assert.equal(open.toldToReload(), 0);
});

const planned = (title: string, exits: Record<string, number> = {}) => ({
  title,
  description: "",
  exits,
});

test("Build this room waits for the changes before it, and reads the room again before it spends", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-queue");
  const { controller, asked, holds } = open;
  const game = Promise.withResolvers<void>();
  open.gameHolds(game.promise);
  const update = open.update(9);
  const removed = open.editPlan((rooms) => void delete rooms["2"]);
  const built = controller.buildRoomFromMap(2, 1);
  await open.buildWaits();
  assert.equal(asked(), 0);
  assert.equal(holds.has("mapBuild"), false, "the player can close the message that holds it up");
  game.resolve();
  await assert.rejects(built, { message: "Room 2 is not in the plan." });
  await Promise.all([update, removed]);
  assert.equal(asked(), 0, "nothing is spent on a room that is gone");
  assert.equal(controller.unsavedRoom(), null);
});

test("Stop ends a map build that waits for the game", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-stop");
  const { controller, asked } = open;
  const game = Promise.withResolvers<void>();
  open.gameHolds(game.promise);
  const update = open.update(9);
  const built = controller.buildRoomFromMap(2, 1);
  await open.buildWaits();
  controller.stopRoomGeneration();
  await built;
  assert.equal(controller.unsavedRoom(), null);
  game.resolve();
  await update;
  await open.project.flush();
  assert.equal(asked(), 0);
  await controller.buildRoomFromMap(2, 1);
  assert.ok(await open.stored(2), "the next build goes on as usual");
});

test("Stop ends a map build whose room still waits for its place in the plan", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-stop-early");
  const { controller, asked } = open;
  const entered = Promise.withResolvers<boolean>();
  const built = controller.buildRoomFromMap(2, 1, () => entered.promise);
  await open.buildWaits();
  controller.stopRoomGeneration();
  await built;
  assert.equal(open.ui.roomGeneration, null);
  entered.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked(), 0);
  // A room that gets no place says why on the map, and costs nothing either.
  await controller.buildRoomFromMap(2, 1, async () => false);
  assert.equal(asked(), 0);
});

test("a map room that Undo took out of the plan waits, and Retry adds it after Redo", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-undone");
  const { controller, asked } = open;
  let entry: ReturnType<typeof open.plan>[string];
  open.duringTurn(async () => {
    await open.editPlan((rooms) => {
      entry = rooms["2"]!;
      delete rooms["2"];
    });
  });
  const built = controller.buildRoomFromMap(2, 1);
  await waitUntil(() => !!open.ui.roomGeneration?.error, "the finished room never waited");
  assert.equal(
    open.ui.roomGeneration!.error,
    "Room 2 was taken out of the plan while it was being built. To add it, choose Redo and then Retry.",
  );
  assert.equal(await open.stored(2), false, "nothing of it is in the game");
  await open.editPlan((rooms) => void (rooms["2"] = entry));
  controller.retryRoomGeneration();
  await built;
  assert.ok(await open.stored(2));
  assert.equal(asked(), 1);
});

test("a map room is built from the built room that leads to it, and never paid for twice", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-way-in", {
    rooms: {
      1: planned("Gate", { south: 3 }),
      2: planned("Unbuilt", { west: 4 }),
      3: planned("Hall", { east: 4 }),
      4: planned("Tower"),
      5: planned("Attic"),
    },
  });
  const { controller, asked, request } = open;
  // The exit of this moment counts, not the one that the map was drawn with.
  await open.editPlan((rooms) => void (rooms["1"]!.exits = { north: 3 }));
  await controller.buildRoomFromMap(3, 40);
  assert.deepEqual([request()["from"], request()["plannedExit"]], [1, "north"]);
  await assert.rejects(controller.buildRoomFromMap(3, 1), {
    message: "Room 3 is already built.",
  });
  assert.equal(asked(), 1);
  // Room 2 leads there too, and nobody can come from it yet.
  await controller.buildRoomFromMap(4, 1);
  assert.deepEqual([request()["from"], request()["plannedExit"]], [3, "east"]);
  await controller.buildRoomFromMap(5, 3);
  assert.deepEqual([request()["from"], request()["plannedExit"]], [3, undefined]);
});

for (const [what, says] of [
  ["built", "Room 2 is already built."],
  ["taken out of the plan", "Room 2 is not in the plan."],
] as const)
  test(`a room that is ${what} while the game answers costs nothing`, async (t) => {
    const open = await openProjectWithRefusingStorage(t, `map-late-${what.length}`);
    open.whenGameAsked(async () => {
      open.whenGameAsked(async () => {});
      if (what === "built") await open.update(2);
      else await open.editPlan((rooms) => void delete rooms["2"]);
    });
    await assert.rejects(open.controller.buildRoomFromMap(2, 1), { message: says });
    assert.equal(open.asked(), 0);
  });

test("a plan edit while a room is made goes in beside it, and no record of the Agent has an older plan", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-beside-turn");
  const { author } = open;
  open.duringTurn(async () => {
    await open.editPlan((rooms) => void (rooms["50"] = planned("Attic")));
    assert.equal(author.task.snapshot().status, "idle");
  });
  await open.controller.buildRoomFromMap(2, 1);
  assert.ok(await open.stored(2));
  assert.equal(open.plan()["50"]?.title, "Attic");
  await open.editPlan((rooms) => void (rooms["51"] = planned("Cellar")));
  // What the tape, a kept session and a download take from the Agent.
  const { authoring } = author.snapshotAuthoring() as {
    authoring: { world: { rooms: ReturnType<typeof open.plan> } };
  };
  assert.deepEqual(authoring.world.rooms, open.plan());
});

test("a room that the project would refuse goes back to the model, and is not paid for again", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-town", {
    // A town that is planned further than it is built, in a game whose rooms do not make themselves.
    rooms: {
      1: planned("Gate", { north: 2 }),
      2: planned("Square", { north: 3 }),
      3: planned("Well"),
    },
    roomGeneration: false,
    config: { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
  });
  const bodies: string[] = [];
  const call = (call_id: string, name: string, input: unknown) => ({
    type: "function_call",
    call_id,
    name,
    arguments: JSON.stringify(input),
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    const output =
      bodies.length === 1
        ? [
            call("gate", "write_logic", { room: 1, source: "new.room(2); return;" }),
            call("room", "write_logic", { room: 2, source: "new.room(3); return;" }),
            call("picture", "write_picture", { room: 2, source: "vis 1\nfill 0,0\nend" }),
            call("finish", "finish", { testReasons: null }),
          ]
        : [
            call("again", "write_logic", { room: 2, source: "return;" }),
            call("done", "finish", { testReasons: null }),
          ];
    return new Response(providerSse("openai", { id: String(bodies.length), output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  await open.controller.buildRoomFromMap(2, 1);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1]!, /refers to a part this game does not have/);
  assert.match(bodies[1]!, /LOGIC 2: [^"]*3/, "the model reads which part it is");
  assert.ok(await open.stored(2));
  assert.equal(open.asked(), 1);
  assert.deepEqual(open.plan()["2"]!.exits, { north: 3 }, "the creator's exit waits on the map");
});

test("a World map room never saves over what another tab saved while the model wrote it", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-moved");
  const files = (await loadAuthoredGame(open.projectId()))!.files;
  const moved = openContainer(new Map(Object.entries(files)));
  moved.putResource("logic", 9, assembleLogic("return;", { dictionary: new Map() }).payload);
  open.duringTurn(async () => {
    assert.ok(await updateAuthoredGameFiles(open.projectId(), Object.fromEntries(moved.files)));
  });
  await assert.rejects(open.controller.buildRoomFromMap(2, 1), {
    message: "Changed in another tab. Reopen this game.",
  });
  assert.equal(open.project.saveStatus().state, "conflict");
  assert.ok((await open.stored(9)) && !(await open.stored(2)));
  assert.equal(open.asked(), 1);
  assert.equal(open.ui.roomGeneration, null);
});

test("the World map builds a room while an Update needs a restart", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "map-restart");
  open.gameAnswers("restartRequired");
  await open.update(9);
  await open.controller.buildRoomFromMap(2, 1);
  assert.equal(open.project.closed, false, "a game that is behind is no change elsewhere");
  assert.ok((await open.stored(9)) && (await open.stored(2)));
});

test("AI settings saved while a finished walked room waits leave the room to Retry", async (t) => {
  const refusing = await gameWithRefusingStorage(t, "settings-walked");
  const { projectId, running, controller, author, ui, storageRefuses, waits, game, asked } =
    refusing;
  storageRefuses(true);
  const built = controller.handleRoomAuthoring(
    { op: "room", context: { room: 2, from: 1 } },
    author,
    () => {},
  );
  await waits();
  // Once with no space and once with space, when the settings also store the conversation.
  await controller.updateAiConfig({ ...mockConfig, model: "second-model" });
  storageRefuses(false);
  await controller.updateAiConfig({ ...mockConfig, model: "third-model" });
  await waits();
  controller.retryRoomGeneration();
  await built;
  assert.equal(asked(), 1, "Retry never asks the model again");
  assert.equal(ui.powerUp.error, "");
  const stored = async () => {
    const { files } = (await loadAuthoredGame(projectId))!;
    const container = openContainer(new Map(Object.entries(files)));
    return { container, revision: await gameRevision(files) };
  };
  const saved = await stored();
  assert.ok(saved.container.getResource("logic", 2), "Retry saves the finished room");
  // The worker loads its answer and says so.
  for (const resource of ["logic", "picture"] as const) {
    const payload = saved.container.getResource(resource, 2);
    if (payload) running.putResource(resource, 2, payload);
  }
  running.putFile("WORDS.TOK", saved.container.files.get("WORDS.TOK")!);
  controller.roomAnswered();
  await waitUntil(() => game().revision === saved.revision, "the game never took the room");
  // The Agent goes on with the new settings, in a game that has the room.
  const session = controller.getSession()!;
  assert.equal(session.getProviderContext().model, "third-model");
  assert.ok(session.state.container.getResource("logic", 2));
  const generation = (await loadAuthoredGame(projectId))!.generation;
  await controller.saveConversationOnExit(game(), session);
  assert.equal((await loadAuthoredGame(projectId))!.model, "third-model");
  assert.equal((await loadAuthoredGame(projectId))!.generation, generation);
  assert.ok((await stored()).container.getResource("logic", 2), "the next save keeps the room");
  await clearCachedGame(projectId);
});

test("AI settings saved while a finished World map room waits leave the room to Retry", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "settings-map");
  const { controller, ui, asked } = open;
  open.gameAnswers("silent");
  const built = controller.buildRoomFromMap(2, 1);
  await waitUntil(() => !!ui.roomGeneration?.error, "the finished room never waited");
  await controller.updateAiConfig({ ...mockConfig, model: "second-model" });
  assert.ok(ui.roomGeneration?.error, "the room still waits");
  open.gameAnswers("committed");
  controller.retryRoomGeneration();
  await built;
  assert.equal(asked(), 1, "Retry never asks the model again");
  assert.equal(ui.powerUp.error, "");
  assert.ok(await open.stored(2));
  // The Agent goes on with the new settings, in a game that has the room.
  const session = controller.getSession()!;
  assert.equal(session.getProviderContext().model, "second-model");
  assert.ok(session.state.container.getResource("logic", 2));
});

test("AI settings saved while a room is made are stored at once, and the next room takes them", async (t) => {
  const open = await openProjectWithRefusingStorage(t, "settings-running");
  const { controller, author } = open;
  const finish = Promise.withResolvers<void>();
  const handle = author.handle;
  author.handle = (request, beforeAdopt) =>
    handle(request, async () => {
      await finish.promise;
      await beforeAdopt?.();
    });
  const built = controller.buildRoomFromMap(2, 1);
  await waitUntil(() => author.task.snapshot().status === "running", "the room never started");
  let stored = false;
  await controller.updateAiConfig({ ...mockConfig, model: "second-model" }, () => (stored = true));
  assert.equal(stored, true, "the save waits for no room");
  assert.equal(controller.getSession(), author);
  assert.equal(author.getProviderContext().model, mockConfig.model);
  finish.resolve();
  await built;
  await controller.buildRoomFromMap(3, 1);
  assert.equal(controller.getSession()!.getProviderContext().model, "second-model");
  assert.ok(await open.stored(3));
});

for (const when of ["before the turn", "mid-turn"] as const) {
  test(`a room written mid-play is refused when the stored project moved ${when}`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`jit-room-stale-${when === "mid-turn" ? "mid" : "before"}`);
    const files = createTestFiles();
    await saveAuthoredGame(projectId, {
      title: "JIT stale",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
      roomGeneration: true,
    });
    const baseRevision = await gameRevision(files);
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "JIT stale",
      revision: baseRevision,
      files,
      words: [],
    };
    // A Studio commit from another tab: the stored project moves past the
    // revision the running game was built on.
    const moved = openContainer(new Map(Object.entries(files)));
    moved.putResource("logic", 3, assembleLogic("return;", { dictionary: new Map() }).payload);
    const movedFiles = Object.fromEntries(moved.files);
    const keepElsewhere = async () =>
      assert.equal(await updateAuthoredGameFiles(projectId, movedFiles), true);
    if (when === "before the turn") await keepElsewhere();
    const room = assembleLogic("return;", { dictionary: new Map() }).payload;
    let spent = false;
    const ui = {
      roomGeneration: null as RoomGenerationUiState | null,
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    };
    const controller = useAuthoringController({
      state: ui,
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      configForGame: (_p, config) => config,
      getLlmConfig: () => ({ provider: "stub", apiKey: "", model: "offline-stub" }),
    });
    // The session's contract: the host's gate runs before the staged room
    // lands in the session's container.
    const agent = {
      handle: async (_req: unknown, beforeAdopt?: () => Promise<void>) => {
        spent = true;
        if (when === "mid-turn") await keepElsewhere();
        await beforeAdopt?.();
        controller.getSession()!.state.container.putResource("logic", 2, room);
        return "Room created";
      },
    };
    const failedRoom = controller.handleRoomAuthoring(
      { op: "room", context: { room: 2 } },
      agent,
      () => {},
    );
    await waitUntil(() => !!ui.roomGeneration?.error, "the stale room error did not arrive");
    assert.equal(ui.roomGeneration?.error, STALE_TURN_MESSAGE);
    controller.stopRoomGeneration();
    assert.equal(await failedRoom, "");
    assert.equal(spent, when === "mid-turn", "a turn already behind storage never spends");
    // The room panel the request opened shows the refusal and its recovery.
    assert.equal(ui.powerUp.mode, "remix");
    assert.equal(ui.roomGeneration, null);
    assert.equal(ui.powerUp.offerReload, true);
    assert.equal(ui.powerUp.busy, false);
    assert.equal(controller.getSession()!.state.container.getResource("logic", 2), null);
    assert.equal(game.revision, baseRevision);
    const stored = (await loadAuthoredGame(projectId))!;
    assert.equal(await gameRevision(stored.files), await gameRevision(movedFiles));
    await clearCachedGame(projectId);
  });
}

for (const stopped of [false, true]) {
  test(
    stopped
      ? "Stop before the authoring stack arrives prevents the room request"
      : "the authoring stack loads on the first AI action, under the room's progress",
    async (t) => {
      // Play boots without the authoring stack: constructing the controller
      // loads nothing, and the first room a created game writes waits for the
      // load while the room panel already shows the room being written.
      installLocalStorageMock(t);
      const projectId = testProjectId("lazy-authoring-stack");
      const files = createTestFiles();
      await saveAuthoredGame(projectId, {
        title: "Lazy Stack Game",
        provider: "stub",
        model: "offline-stub",
        files,
        words: [],
        roomGeneration: true,
      });
      const bootedGame: BootedGame = {
        installed: false,
        projectId,
        title: "Lazy Stack Game",
        revision: await gameRevision(files),
        files,
        words: [],
      };
      let loads = 0;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => (release = resolve));
      const loadAuthoring: AuthoringLoader = async () => {
        loads++;
        await arrived;
        return authoringStack;
      };
      const ui = {
        roomGeneration: null as RoomGenerationUiState | null,
        phase: "running" as const,
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      };
      const controller = useAuthoringController({
        state: ui,
        getWorker: () => null,
        query: async <T>() => null as T,
        logAgent: () => {},
        readFrames: async () => [],
        pauseEngine: () => {},
        resumeEngine: () => {},
        getBootedGame: () => bootedGame,
        flushAutosave: async () => {},
        configForGame: (_p, config) => config,
        getLlmConfig: () => mockConfig,
        loadAuthoring,
      });
      assert.equal(loads, 0, "constructing the controller loads nothing");

      let handled = false;
      const answer = controller.handleRoomAuthoring(
        { op: "room", context: { room: 2 } },
        {
          handle: async () => {
            handled = true;
            return "Room created";
          },
        },
        () => {},
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(loads, 1, "the first AI action starts the load");
      assert.equal(controller.getSession(), null, "no session before the stack arrives");
      assert.equal(handled, false);
      assert.deepEqual(
        { room: ui.roomGeneration?.room, busy: ui.roomGeneration?.busy, open: ui.powerUp.open },
        { room: 2, busy: true, open: false },
        "the room progress shows while the stack loads",
      );

      if (stopped) controller.stopRoomGeneration();
      release();
      assert.equal(await answer, stopped ? "" : "Room created");
      assert.equal(handled, !stopped);
      assert.equal(controller.getSession() instanceof AgentSession, !stopped);
      await clearCachedGame(projectId);
    },
  );
}

test("an Agent that did not download says so plainly, and opens on the next try", async (t) => {
  installLocalStorageMock(t);
  let offline = true;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (offline && specifier.endsWith("/installedConversation.ts"))
        throw new TypeError("Failed to fetch dynamically imported module");
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const powerUp = createMockPowerUp();
  let paused = false;
  const files = createTestFiles();
  const game: BootedGame = {
    installed: true,
    alias: "demo",
    title: "Demo",
    revision: await gameRevision(files),
    files,
    words: [],
  };
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp,
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getConversationMode: () => "play",
    getLlmConfig: () => mockConfig,
    getWorker: () => null,
    query: async <T>(type: string) => (type === "state" ? ({ room: 3 } as T) : (null as T)),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {
      paused = true;
    },
    resumeEngine: () => {
      paused = false;
    },
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });

  await controller.openPowerUp(mockConfig);
  assert.equal(powerUp.error, AUTHORING_LOAD_FAILED);
  assert.equal(powerUp.busy, false);
  controller.closePowerUp();
  assert.equal(paused, false, "the game goes on");

  offline = false;
  await controller.openPowerUp(mockConfig);
  assert.equal(powerUp.error, "");
  assert.ok(await controller.getConversationAgent());
  controller.resetSession();
});

test("a request left behind with its game changes nothing in the next game", async (t) => {
  installLocalStorageMock(t);
  const reached = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", () => {
    reached.resolve();
    return answer.promise;
  });
  const config = { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" } as const;
  const files = createTestFiles();
  const installed = (alias: string, revision: BootedGame["revision"]): BootedGame => ({
    installed: true,
    alias,
    title: alias,
    revision,
    files,
    words: [],
  });
  let game = installed("first", await gameRevision(files));
  const ui = {
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const controller = useAuthoringController({
    state: ui,
    getConversationMode: () => "play",
    getLlmConfig: () => config,
    getWorker: () => null,
    query: async <T>(type: string) => (type === "state" ? ({ room: 1 } as T) : (null as T)),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });
  const asked = controller.submitPowerUp("Where next?");
  await reached.promise;
  assert.equal(ui.powerUp.busy, true);

  game = installed("second", testRevision("second game"));
  controller.resetSession();
  ui.powerUp.busy = false;
  ui.agentTask = null;
  answer.resolve(new Response("{}", { status: 400 }));
  await asked;
  assert.deepEqual(
    { busy: ui.powerUp.busy, error: ui.powerUp.error, task: ui.agentTask },
    { busy: false, error: "", task: null },
  );
});

test("Agent opens on Connect AI at once when no model is connected, before the engine answers", async () => {
  // The drawer never shows its prompt line first and then swaps it for the
  // connect prompt once the engine's state query returns.
  const ui = {
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  ui.powerUp.mode = "ask";
  let answer!: (state: unknown) => void;
  const files = createTestFiles();
  const controller = useAuthoringController({
    state: ui,
    getWorker: () => null,
    query: <T>() => new Promise<T>((resolve) => (answer = resolve as (state: unknown) => void)),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => ({
      installed: true,
      alias: "demo",
      title: "Demo",
      revision: testRevision("ask-connect-ai"),
      files,
      words: [],
    }),
    flushAutosave: async () => {},
    loadAuthoring: async () => assert.fail("an unconnected Agent loads no session"),
  });

  const opening = controller.openPowerUp({ provider: "openai", apiKey: "", model: "gpt-6-astra" });
  assert.equal(ui.powerUp.open, true);
  assert.equal(ui.powerUp.needsConfig, true, "Connect AI shows while the engine is asked");
  answer({ room: 1 });
  await opening;
  assert.equal(ui.powerUp.needsConfig, true);
  assert.equal(ui.powerUp.room, 1);
  assert.equal(ui.powerUp.error, "");
  assert.equal(controller.getSession(), null);
});

/**
 * Two tabs on one project: this tab booted `files`, then the other tab kept
 * an edit — new bytes, the source that describes them and its conversation.
 * Whatever this tab saves next must not replace that record.
 */
async function staleTab(t: { after: (fn: () => void) => void }, name: string) {
  const projectId = testProjectId(name);
  t.after(() => clearCachedGame(projectId));
  installLocalStorageMock(t);
  const files = createTestFiles();
  await saveAuthoredGame(projectId, {
    title: "Two tabs",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Two tabs",
    revision: await gameRevision(files),
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
  };
  const kept = openContainer(new Map(Object.entries(files)));
  kept.putResource("logic", 2, assembleLogic("return;", { dictionary: new Map() }).payload);
  const otherTab = AgentSession.fromAuthoredData(
    mockConfig,
    () => {},
    Object.fromEntries(kept.files),
    [],
  );
  otherTab.state.sources.logics.set(2, "return;");
  assert.equal(
    await updateGameConversation(
      projectId,
      [{ role: "user", content: "the other tab's conversation" }],
      "other-tab",
      otherTab.getAuthoringState(),
      "stub",
      "offline-stub",
      { ...Object.fromEntries(kept.files), "WORDS.TOK": files["WORDS.TOK"]! },
    ),
    true,
  );
  const newer = (await loadAuthoredGame(projectId))!;
  const ui = {
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const controller = useAuthoringController({
    state: ui,
    getWorker: () => null,
    query: async <T>(type: string) => (type === "state" ? ({ room: 1 } as T) : (null as T)),
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });
  const session = AgentSession.fromAuthoredData(mockConfig, () => {}, files, []);
  controller.setSession(session);
  /** The other tab's record, byte for byte: its files, sources, bindings and conversation. */
  async function untouched(): Promise<void> {
    const stored = (await loadAuthoredGame(projectId))!;
    assert.equal(stored.generation, newer.generation, "nothing was written over the newer save");
    assert.deepEqual(stored.files, newer.files);
    assert.deepEqual(stored.authoringState, newer.authoringState);
    assert.deepEqual(stored.transcript, newer.transcript);
  }
  return { ui, controller, game, files, session, untouched };
}

const staleSave = (error: unknown) =>
  error instanceof ResourceCommitError &&
  error.code === "stale" &&
  error.behindStorage &&
  error.message === STALE_SAVE_MESSAGE;

for (const outcome of ["ready", "disposed", "retired"] as const) {
  test(`AI settings wait for the Agent chat's catalog fork before loading its session (${outcome})`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId("settings-catalog-fork");
    const files = createTestFiles();
    const revision = computeResourceRevision(files);
    await saveAuthoredGame(projectId, {
      title: "Catalog",
      files,
      words: [],
      library: {
        version: 1,
        source: "catalog",
        revision,
        catalog: { id: "settings", version: "1" },
        validation: { status: "ready", message: "Ready" },
      },
    });
    const data = (await loadAuthoredGame(projectId))!;
    let game: BootedGame = {
      installed: false,
      projectId,
      title: data.title,
      revision,
      files,
      words: [],
      authoredGame: data,
      historyLifetime: await readHistoryLifetime(projectId),
    };
    const project = openProjectSession({
      data,
      lifetime: game.historyLifetime!,
      admission: {
        runToken: "settings-catalog-run",
        admit: async () => assert.fail("a chat never admits resource changes"),
      },
      forked(saved, lifetime) {
        game = {
          ...game,
          projectId: saved.projectId,
          authoredGame: saved,
          historyLifetime: lifetime,
        };
      },
    });
    t.after(() => project.dispose());
    let activeProject: typeof project | null = project;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => (release = resolve));
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getProjectSession: () => activeProject,
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      loadAuthoring: async () => {
        await loading;
        return authoringStack;
      },
    });
    await project.saveChats(project.chats());
    const applying = controller.updateAiConfig(mockConfig);
    await project.flush();
    assert.notEqual(game.projectId, projectId);
    if (outcome === "disposed") project.dispose();
    if (outcome === "retired") activeProject = null;
    release();
    if (outcome === "ready") {
      await applying;
      assert.equal(controller.getSession()!.getProviderContext().model, mockConfig.model);
      assert.equal(project.saveStatus().state, "saved");
    } else {
      await assert.rejects(applying, /game changed/);
      assert.equal(controller.getSession(), null);
    }
    await clearCachedGame(projectId);
    await clearCachedGame(game.projectId!);
  });
}

// Opening the Agent on a catalog game saves its first chat, which turns the game into the
// player's own copy. Settings saved while an opening whose engine query timed out still apply to
// that copy: the game the player plays did not change.
for (const fork of ["before the opening ends", "during the Save"] as const) {
  test(`AI settings saved during a timed-out opening apply to the catalog copy made ${fork}`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId("settings-opening-fork");
    const files = createTestFiles();
    const revision = computeResourceRevision(files);
    await saveAuthoredGame(projectId, {
      title: "Catalog",
      files,
      words: [],
      library: {
        version: 1,
        source: "catalog",
        revision,
        catalog: { id: "settings", version: "1" },
        validation: { status: "ready", message: "Ready" },
      },
    });
    const data = (await loadAuthoredGame(projectId))!;
    let game: BootedGame = {
      installed: false,
      projectId,
      title: data.title,
      revision,
      files,
      words: [],
      authoredGame: data,
      historyLifetime: await readHistoryLifetime(projectId),
    };
    const project = openProjectSession({
      data,
      lifetime: game.historyLifetime!,
      admission: {
        runToken: "settings-opening-fork-run",
        admit: async () => assert.fail("a chat never admits resource changes"),
      },
      forked(saved, lifetime) {
        game = {
          ...game,
          projectId: saved.projectId,
          authoredGame: saved,
          historyLifetime: lifetime,
        };
      },
    });
    t.after(() => project.dispose());
    // The Agent panel opens the conversation project on its own; it is not open yet.
    let activeProject: typeof project | null = null;
    const engineState = Promise.withResolvers<never>();
    const powerUp = createMockPowerUp();
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp,
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getConversationMode: () => "play",
      getProjectSession: () => activeProject,
      ensureProjectSession: async () => activeProject,
      getWorker: () => null,
      query: () => engineState.promise,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      loadAuthoring: async () => authoringStack,
    });
    const opening = controller.openPowerUp(mockConfig);
    const applying = controller.updateAiConfig({ ...mockConfig, model: "next-model" });
    activeProject = project;
    await project.saveChats(project.chats());
    if (fork === "before the opening ends") {
      await project.flush();
      assert.notEqual(game.projectId, projectId, "the first chat save made the player's copy");
    }
    engineState.reject(new WorkerQueryTimeoutError(1, "state"));
    await opening;
    assert.equal(powerUp.error, "The game did not answer. Reopen the Agent to try again.");
    await applying;
    assert.notEqual(game.projectId, projectId);
    assert.equal(controller.getSession()?.getProviderContext().model, "next-model");
    await clearCachedGame(projectId);
    await clearCachedGame(game.projectId!);
  });
}

test("a stale tab's AI settings change says the game changed elsewhere and never saves over the newer project", async (t) => {
  const { ui, controller, untouched } = await staleTab(t, "two-tab-ai-config");
  await controller.updateAiConfig({ ...mockConfig, model: "another-model" });
  assert.equal(controller.getSession()?.getProviderContext().model, "another-model");
  assert.equal(ui.powerUp.error, STALE_SAVE_MESSAGE);
  assert.equal(ui.powerUp.offerReload, true);
  await untouched();
});

test("a stale tab's history adoption refuses as stale and never rolls the newer project back", async (t) => {
  const { controller, game, files, session, untouched } = await staleTab(t, "two-tab-adopt");
  const boot = {
    files: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [name, bytesToBase64(bytes)]),
    ),
    dictionary: [],
    resourceSet: resourceSetHint({ getFiles: () => new Map(Object.entries(files)) }),
  } as unknown as HistoryBoot;
  await assert.rejects(
    controller.adoptSessionState(game, boot, session.snapshotAuthoring()),
    staleSave,
  );
  await untouched();
  // Without a session the adopted files alone would follow: refused the same way.
  controller.setSession(null);
  await assert.rejects(controller.adoptSessionState(game, boot, undefined), staleSave);
  await untouched();
});

test("a history adoption with no session stores the adopted files over the record it booted on", async (t) => {
  const projectId = testProjectId("adopt-no-session");
  t.after(() => clearCachedGame(projectId));
  installLocalStorageMock(t);
  const files = createTestFiles();
  const later = openContainer(new Map(Object.entries(files)));
  later.putResource("logic", 2, assembleLogic("return;", { dictionary: new Map() }).payload);
  const laterFiles = { ...Object.fromEntries(later.files), "WORDS.TOK": files["WORDS.TOK"]! };
  await saveAuthoredGame(projectId, {
    title: "Rewound",
    provider: "stub",
    model: "offline-stub",
    files: laterFiles,
    words: [],
  });
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Rewound",
    revision: await gameRevision(laterFiles),
    files: laterFiles,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
  };
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
    },
    getWorker: () => null,
    query: async <T>() => null as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
  });
  // Resume from a moment before logic 2 was added.
  const boot = {
    files: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [name, bytesToBase64(bytes)]),
    ),
    dictionary: [],
    resourceSet: resourceSetHint({ getFiles: () => new Map(Object.entries(files)) }),
  } as unknown as HistoryBoot;
  await controller.adoptSessionState(game, boot, undefined);
  const stored = (await loadAuthoredGame(projectId))!;
  assert.equal(await gameRevision(stored.files), await gameRevision(files));
  assert.equal(game.revision, await gameRevision(files));
});

for (const saved of ["a renamed room", "a plan that Undo took back", "a plan beside the parts"])
  test(`a rewind in Play keeps ${saved}, whatever the tape had`, async (t) => {
    const projectId = testProjectId(`rewind-keeps-plan-${saved.length}`);
    t.after(() => clearCachedGame(projectId));
    installLocalStorageMock(t);
    const files = createTestFiles();
    const rooms = (title: string) => ({ 1: planned(title), 2: planned("Cellar") });
    const kept = saved === "a plan that Undo took back" ? {} : rooms("The Gallery");
    await saveAuthoredGame(projectId, {
      title: "Rewound",
      provider: "stub",
      model: "offline-stub",
      files,
      words: [],
      workspace: writeProjectWorkspace(
        saved === "a renamed room" ? { world: JSON.stringify({ rooms: kept }) } : {},
      ),
      // Older games have their plan only here.
      ...(saved === "a plan beside the parts"
        ? {
            authoringState: {
              authoring: {
                version: 1,
                bindings: {},
                world: { rooms: kept, facts: {}, quests: {} },
              },
            },
          }
        : {}),
    });
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Rewound",
      revision: await gameRevision(files),
      files,
      words: [],
      historyLifetime: await readHistoryLifetime(projectId),
    };
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
    });
    const author = await controller.getOrCreateSession(game, mockConfig);
    // The tape has the plan from before the creator changed it in Create.
    author.state.authoring.world.rooms = rooms("The Hall");
    const boot = {
      files: Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [name, bytesToBase64(bytes)]),
      ),
      dictionary: [],
      resourceSet: resourceSetHint({ getFiles: () => new Map(Object.entries(files)) }),
    } as unknown as HistoryBoot;
    await controller.adoptSessionState(game, boot, author.snapshotAuthoring());
    assert.deepEqual(author.state.authoring.world.rooms, kept);
    const { authoringState } = (await loadAuthoredGame(projectId))!;
    const { world } = authoringState!["authoring"] as { world: { rooms: unknown } };
    assert.deepEqual(world.rooms, kept, "the next visit has it too");
  });

for (const action of ["retry", "stop"] as const) {
  test(`room generation keeps its error visible with the drawer closed until ${action}`, async (t) => {
    installLocalStorageMock(t);
    const files = createTestFiles();
    const projectId = testProjectId(`room-recovery-${action}`);
    await saveAuthoredGame(projectId, {
      title: "Room recovery",
      provider: "stub",
      model: "stub",
      files,
      words: [],
      roomGeneration: true,
    });
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Room recovery",
      files,
      words: [],
      revision: await gameRevision(files),
    };
    const state = {
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      roomGeneration: null as { busy: boolean; error: string; room: number } | null,
    };
    const controller = useAuthoringController({
      state,
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      configForGame: (_p, config) => config,
      getLlmConfig: () => mockConfig,
    });
    let attempts = 0;
    const pending = controller.handleRoomAuthoring(
      { op: "room", context: { room: 2, from: 1 } },
      {
        handle: async () => {
          attempts++;
          if (attempts === 1) throw new Error("The provider connection failed.");
          return controller.getSession()!.handle({ op: "room", context: { room: 2, from: 1 } });
        },
      },
      () => {},
    );
    void pending.catch(() => {});
    await waitUntil(() => !!state.roomGeneration?.error, "the room error did not arrive");
    assert.equal(state.powerUp.open, false);
    assert.equal(state.roomGeneration?.room, 2);
    assert.equal(state.roomGeneration?.busy, false);
    assert.equal(state.roomGeneration?.error, "The provider connection failed.");
    if (action === "retry") controller.retryRoomGeneration();
    else controller.stopRoomGeneration();
    const result = await pending;
    assert.equal(Boolean(result), action === "retry");
    assert.equal(attempts, action === "retry" ? 2 : 1);
    if (action === "stop") assert.equal(state.roomGeneration, null);
    controller.resetSession();
    await clearCachedGame(projectId);
  });
}

for (const outcome of [
  "retry",
  "stop before commit",
  "stop after commit",
  "replaced",
  "index failure",
] as const) {
  test(`a standalone room answers only with a saved room in its own project (${outcome})`, async (t) => {
    const projectId = testProjectId(`standalone-room-${outcome.replaceAll(" ", "-")}`);
    t.after(() => clearCachedGame(projectId));
    installLocalStorageMock(t);
    const files = createTestFiles();
    await saveAuthoredGame(projectId, { title: "Room game", files, words: [] });
    const game: BootedGame = {
      installed: false,
      projectId,
      title: "Room game",
      files,
      words: [],
      revision: await gameRevision(files),
      historyLifetime: await readHistoryLifetime(projectId),
    };
    const state = {
      phase: "running" as const,
      powerUp: createMockPowerUp(),
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      roomGeneration: null as RoomGenerationUiState | null,
    };
    let reload = false;
    const controller = useAuthoringController({
      state,
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      onBehindStorage: () => {
        reload = true;
      },
    });
    t.after(() => controller.resetSession());
    const author = AgentSession.fromAuthoredData(mockConfig, () => {}, files, []);
    controller.setSession(author);
    const room = assembleLogic("return;", { dictionary: new Map() }).payload;
    let generated = 0;
    let rejected = false;
    let lifetimeReads = 0;
    const get = records.get.bind(records);
    const set = records.set.bind(records);
    t.mock.method(records, "get", (key: IDBValidKey) => {
      // The write transaction reads the lifetime after the gate and the body read.
      if (generated && key === `lifetime/${projectId}` && ++lifetimeReads === 3) {
        if (outcome === "stop before commit") controller.stopRoomGeneration();
        if (outcome === "replaced") {
          // A second tab recreated the project at the same generation before this write.
          set(projectId, { ...(get(projectId) as object), title: "Replacement" });
          set(key, { projectId: key, epoch: "replacement-lifetime", deleted: false });
        }
      }
      return get(key);
    });
    t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === projectId && outcome === "retry" && !rejected) {
        rejected = true;
        throw new DOMException("Quota injected", "QuotaExceededError");
      }
      return set(key, value);
    });
    const setIndex = localStorage.setItem.bind(localStorage);
    t.mock.method(localStorage, "setItem", (key: string, value: string) => {
      if (key === getStorageKey(projectId)) {
        if (outcome === "stop after commit") controller.stopRoomGeneration();
        if (outcome === "index failure")
          throw new DOMException("Quota injected", "QuotaExceededError");
      }
      setIndex(key, value);
    });
    let response: string | undefined;
    const result = controller
      .handleRoomAuthoring(
        { op: "room", context: { room: 2 } },
        {
          handle: async () => {
            generated++;
            author.state.container.putResource("logic", 2, room);
            return "Room created";
          },
        },
        () => {},
      )
      .then((answer) => (response = answer));
    if (outcome === "retry" || outcome === "replaced") {
      await waitUntil(
        () => Boolean(state.roomGeneration?.error) || response !== undefined,
        "storage attempted to save the room",
      );
      assert.equal(response, undefined, "a refused save leaves the room request parked");
      assert.equal(author.state.container.getResource("logic", 2), null);
      if (outcome === "retry") controller.retryRoomGeneration();
      else controller.stopRoomGeneration();
    } else if (outcome === "index failure") {
      await waitUntil(
        () => Boolean(state.roomGeneration?.error) || response !== undefined,
        "storage attempted to save the room",
      );
      assert.equal(response, "Room created", "the committed body authorizes the room answer");
    }
    const answered = outcome === "retry" || outcome === "index failure";
    assert.equal(await result, answered ? "Room created" : "");
    assert.equal(generated, 1, "Retry saves the staged room without generating again");
    const stored = (await loadAuthoredGame(projectId))!;
    if (outcome === "replaced") assert.equal(stored.title, "Replacement");
    const savedRoom = openContainer(new Map(Object.entries(stored.files))).getResource("logic", 2);
    if (answered || outcome === "stop after commit") assert.deepEqual(savedRoom, room);
    else assert.equal(savedRoom, null);
    if (outcome === "stop after commit") {
      assert.equal(game.behindStorage, true);
      assert.equal(reload, true);
    }
    if (!answered) {
      assert.equal(state.roomGeneration, null);
      assert.equal(author.state.container.getResource("logic", 2), null);
    }
  });
}

test("installed Play transfer waits for the active read-only turn and carries its exact conversation into Create", async () => {
  const files = Object.fromEntries(createContainer().files);
  const booted: BootedGame = {
    installed: true,
    title: "Installed",
    files,
    words: [],
    revision: computeResourceRevision(files),
  };
  const waiting = Promise.withResolvers<Record<string, Uint8Array>>();
  const inspected = Promise.withResolvers<void>();
  const worker = {} as Worker;
  const ui = {
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const controller = useAuthoringController({
    state: ui,
    getWorker: () => worker,
    query: async <T>() => {
      inspected.resolve();
      return (await waiting.promise) as T;
    },
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => booted,
    flushAutosave: async () => {},
    getLlmConfig: () => mockConfig,
    getConversationMode: () => "play",
  });
  const agent = (await controller.getConversationAgent())!;
  const running = agent.submit({ instruction: "Explain the game", mode: "play" });
  await inspected.promise;
  let transferred = false;
  const transfer = controller.prepareConversationTransfer().then((chats) => {
    transferred = true;
    return chats;
  });
  await Promise.resolve();
  assert.equal(transferred, false);
  waiting.resolve(files);
  await running;
  const chats = (await transfer)!;
  assert.equal(chats.active, agent.current().id);
  assert.deepEqual(chats.chats[0]!.messages, agent.current().messages);
  assert.equal(chats.chats[0]!.messages[0]!.request!.capability, "inspect");
  assert.deepEqual(ui.powerUp.messages, []);
  controller.resetSession();
});

for (const source of ["catalog", "zip"] as const) {
  test(`first Play conversation in a ${source} project acquires its project owner and survives reload`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`play-conversation-${source}`);
    const files = createTestFiles();
    await saveAuthoredGame(projectId, {
      title: "Play project",
      files,
      words: [],
      imported: true,
      library: {
        version: 1,
        source,
        revision: computeResourceRevision(files),
        validation: { status: "ready", message: "Ready" },
      },
    });
    let project: ReturnType<typeof openProjectSession> | null = null;
    const owners: ReturnType<typeof openProjectSession>[] = [];
    let acquisitions = 0;
    let admissions = 0;
    let booted: BootedGame = {
      installed: false,
      title: "Play project",
      projectId,
      files,
      words: [],
      revision: computeResourceRevision(files),
      historyLifetime: await readHistoryLifetime(projectId),
    };
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => booted,
      flushAutosave: async () => {},
      getLlmConfig: () => mockConfig,
      getConversationMode: () => "play",
      getProjectSession: () => project,
      async ensureProjectSession() {
        acquisitions++;
        project = openProjectSession({
          data: (await loadAuthoredGame(booted.projectId!))!,
          lifetime: booted.historyLifetime!,
          forked(data, lifetime) {
            booted = {
              ...booted,
              projectId: data.projectId,
              authoredGame: data,
              historyLifetime: lifetime,
            };
          },
          admission: {
            runToken: `play-${acquisitions}`,
            async admit() {
              admissions++;
              assert.fail("Play conversation attempted resource admission");
            },
          },
        });
        owners.push(project);
        await project.ready;
        return project;
      },
    });
    try {
      const first = (await controller.getConversationAgent())!;
      assert.equal(
        acquisitions,
        1,
        "stored Play must acquire the project owner, not an installed adapter",
      );
      await first.retryChatSave();
      assert.equal(first.error, "");
      await first.submit({ instruction: "Could I have a hint?", mode: "play" });
      const messages = first.current().messages;
      const id = first.current().id;
      assert.equal(first.chatSaveError, "");
      controller.resetSession();
      project!.dispose();
      project = null;
      const reopened = (await controller.getConversationAgent())!;
      assert.equal(acquisitions, 2);
      assert.equal(reopened.current().id, id);
      assert.deepEqual(reopened.current().messages, messages);
      assert.equal(admissions, 0);
      if (source === "catalog") assert.notEqual(booted.projectId, projectId);
      else assert.equal(booted.projectId, projectId);
      assert.deepEqual((await loadAuthoredGame(projectId))!.files, files);
      assert.deepEqual((await loadAuthoredGame(booted.projectId!))!.files, files);
    } finally {
      controller.resetSession();
      for (const owner of owners) owner.dispose();
      await clearCachedGame(projectId);
      if (booted.projectId !== projectId) await clearCachedGame(booted.projectId!);
    }
  });
}

for (const turn of ["room", "map"] as const) {
  test(`Tests are documents: a ${turn} build permits test saves while its loader waits`, async (t) => {
    installLocalStorageMock(t);
    const projectId = testProjectId(`test-write-${turn}`);
    const files = createTestFiles();
    await saveAuthoredGame(projectId, { title: "Build", files, words: [], roomGeneration: true });
    const data = (await loadAuthoredGame(projectId))!;
    const project = openProjectSession({
      data,
      lifetime: (await readHistoryLifetime(projectId))!,
      admission: {
        runToken: `test-write-${turn}`,
        admit: async () => assert.fail("test writes wait"),
      },
    });
    const gate = Promise.withResolvers<typeof authoringStack>();
    const reached = Promise.withResolvers<void>();
    const game: BootedGame = {
      installed: false,
      projectId,
      title: data.title,
      files,
      words: [],
      revision: await gameRevision(files),
    };
    const controller = useAuthoringController({
      state: {
        phase: "running",
        powerUp: createMockPowerUp(),
        agentTask: null,
        agentLog: [],
        profile: "2.936",
      },
      getProjectSession: () => project,
      getWorker: () => null,
      query: async <T>() => null as T,
      logAgent: () => {},
      readFrames: async () => [],
      pauseEngine: () => {},
      resumeEngine: () => {},
      getBootedGame: () => game,
      flushAutosave: async () => {},
      configForGame: (_p, config) => config,
      getLlmConfig: () => mockConfig,
      loadAuthoring: () => {
        reached.resolve();
        return gate.promise;
      },
    });
    const pending =
      turn === "room"
        ? controller.handleRoomAuthoring(
            { op: "room", context: { room: 2 } },
            { handle: async () => "" },
            () => {},
          )
        : controller.buildRoomFromMap(2, 1);
    void pending.catch(() => {});
    try {
      await reached.promise;
      await saveTests(project, {
        kind: "merge",
        tests: [{ name: "during build", room: 1, steps: [], expect: null }],
      });
      assert.match(String(project.model.capture().read("tests")!.content), /during build/);
    } finally {
      controller.stopRoomGeneration();
      gate.reject(new Error("Build cancelled by the test."));
      await pending.catch(() => {});
      controller.resetSession();
      project.dispose();
      await clearCachedGame(projectId);
    }
  });
}

test("a walked-in room whose save is refused after admission stays on the project save status without logging an error", async (t) => {
  installLocalStorageMock(t);
  const projectId = testProjectId("walked-room-refused-save");
  const files = Object.fromEntries(createStarterProject("starter").files());
  await saveAuthoredGame(projectId, { title: "Door", files, words: [], roomGeneration: true });
  const storageRefuses = (refuses: boolean) => {
    if (refuses)
      records.set = () => {
        throw new DOMException("Full storage", "QuotaExceededError");
      };
    else Reflect.deleteProperty(records, "set");
  };
  t.after(() => storageRefuses(false));
  const project = openProjectSession({
    data: (await loadAuthoredGame(projectId))!,
    lifetime: (await readHistoryLifetime(projectId))!,
    admission: {
      runToken: "door-refused",
      admit: async () => assert.fail("the game has the room already"),
      admitPreparedRoom: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
  t.after(() => project.dispose());
  await project.ready;
  const game: BootedGame = {
    installed: false,
    projectId,
    title: "Door",
    revision: await gameRevision(files),
    files,
    words: [],
  };
  const ui = reactive({
    roomGeneration: null as RoomGenerationUiState | null,
    phase: "running" as const,
    powerUp: createMockPowerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
    entryProblem: "",
  });
  const loggedErrors: string[] = [];
  let postedSnapshots = 0;
  const worker = {
    postMessage(msg: { type?: string }) {
      if (msg.type === "authoring") postedSnapshots++;
    },
  } as unknown as Worker;
  const controller = useAuthoringController({
    state: ui,
    getProjectSession: () => project,
    getWorker: () => worker,
    query: async <T>() => [] as T,
    logAgent: (kind, detail) => {
      if (kind === "error") loggedErrors.push(detail);
    },
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    flushAutosave: async () => {},
    configForGame: (_p, config) => config,
    getLlmConfig: () => mockConfig,
  });
  t.after(() => controller.resetSession());
  const author = await controller.getOrCreateSession(game, mockConfig);
  const request = { op: "room", context: { room: 2, from: 1 } } as const;
  assert.ok(await controller.handleRoomAuthoring(request, author, () => {}));
  storageRefuses(true);
  const snapshotsBefore = postedSnapshots;
  controller.roomAnswered();
  await waitUntil(() => controller.unsavedRoom() === null, "room publication settled");
  await Promise.resolve();
  assert.equal(project.saveStatus().state, "failed");
  assert.equal(project.saveStatus().message, "Could not save. Retry");
  assert.deepEqual(loggedErrors, [], "refused save must not end up in an unread error log");
  assert.ok(
    postedSnapshots > snapshotsBefore,
    "session snapshot still posts for the room in the game",
  );
  storageRefuses(false);
  await project.flush();
  assert.equal(project.saveStatus().state, "saved");
  await clearCachedGame(projectId);
});
