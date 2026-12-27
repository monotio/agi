import { scheduler as testScheduler } from "node:timers/promises";
/**
 * How saved resources reach the running game, end to end over fake ports: the
 * real authoring controller saves a room, then installs it through the real
 * worker link into the real worker dispatch and Engine. A room written mid-play
 * that the worker declines is saved, never reported installed, and leaves
 * the game behind storage: no old-engine autosave or checkpoint lands under
 * the saved revision.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { memoryStorage } from "./storageFixture.ts";
import { testProjectId } from "./identity.ts";
import { gameContainer, hostTicker } from "./worker-ctx.ts";
import {
  useAuthoringController,
  type PowerUpUiState,
} from "../src/authoring/useAuthoringController.ts";
import { useAutosaveController } from "../src/saves/useAutosaveController.ts";
import { useWorkerLink } from "../src/engine/useWorkerLink.ts";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import {
  clearCachedGame,
  loadAuthoredGame,
  readHistoryLifetime,
  saveAuthoredGame,
  updateAuthoredGameFiles,
} from "../src/project/gameStorage.ts";
import type { BootedGame, ProjectId } from "../src/project/gameTypes.ts";
import type { EngineState, TextHook } from "../src/engine/useEngineTypes.ts";
import type { AgiAudio } from "../src/audio/AgiAudio.ts";
import type { WorkerInbound, WorkerPresentation } from "../src/worker/workerProtocol.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";
import type { AgentHandler } from "../src/agent/hostRequests.ts";
import { openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";

installIndexedDbFixture();

const localValues = memoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: localValues,
});

const STUB: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };
const picture = (colour: number) =>
  compilePictureSource([`vis ${colour}`, "fill 80,80", "end"].join("\n"), {
    profile: DEFAULT_V2_PROFILE,
  }).bytes;
const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;

/** Room 1 draws PIC 1 (blue); with `writesRoom2`, it walks on once into room 2, which does not exist yet. */
function gameFiles(writesRoom2 = false): Record<string, Uint8Array> {
  return Object.fromEntries(
    gameContainer(
      [
        "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;",
        `if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); } ${writesRoom2 ? "if (!isset(f200)) { set(f200); new.room(2); }" : ""} return;`,
      ],
      (c) => {
        c.putResource("picture", 1, picture(1));
        c.putFile("WORDS.TOK", buildWordsTok([]));
      },
    ).files,
  );
}

function powerUp(): PowerUpUiState {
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

/**
 * Store `files` as a project and boot it in a real worker dispatch behind a
 * fake Worker: posts dispatch synchronously, worker → host replies arrive on
 * a later microtask. Room requests reach the controller with `agent`, as the
 * link hands them on.
 */
async function rig(
  t: TestContext,
  name: string,
  hooks: {
    files?: Record<string, Uint8Array>;
    agent?: AgentHandler;
    initialTicks?: number;
  } = {},
) {
  const files = hooks.files ?? gameFiles();
  const projectId: ProjectId = testProjectId(name);
  const revision = await gameRevision(files);
  await saveAuthoredGame(projectId, {
    title: "AI install",
    provider: "stub",
    model: "offline-stub",
    files,
    words: [],
    roomGeneration: true,
  });
  t.after(() => clearCachedGame(projectId));
  let game: BootedGame = {
    installed: false,
    projectId,
    title: "AI install",
    revision,
    files,
    words: [],
    historyLifetime: await readHistoryLifetime(projectId),
  };
  const presentation: WorkerPresentation[] = [];
  const clock = { now: 0 };
  const worker = {
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    postMessage(msg: WorkerInbound) {
      onWorkerMessage(ctx, msg);
    },
    terminate() {},
  };
  const ctx = createWorkerContext({
    control: (message) => queueMicrotask(() => worker.onmessage?.({ data: message })),
    presentation: (message) => void presentation.push(message),
    now: () => clock.now,
  });
  ctx.host = createEngineHost(ctx);
  const linkState = {
    controls: [],
    agentLog: [],
    rows: [],
    powerUp: { messages: [] },
    walkthrough: {},
    debugTrace: [],
    debugTraceDropped: 0,
    debugObjects: [],
    roomJournal: [],
    prompt: null,
    debugChannels: {},
  } as unknown as EngineState;
  let behindNotices = 0;
  let noticeBehind!: () => void;
  const behindStorageNotice = new Promise<void>((resolve) => (noticeBehind = resolve));
  const onBehindStorage = () => {
    behindNotices++;
    noticeBehind();
  };
  const link = useWorkerLink({
    state: linkState,
    hook: { rows: [] } as unknown as TextHook,
    audio: {
      stop() {},
      setMuted() {},
      setPaused() {},
      output() {},
      bindStreamNamespace() {},
    } as unknown as AgiAudio,
    onFrame: () => {},
    logAgent: () => {},
    getBootedGame: () => game,
    getActiveWalkthroughSession: () => 0,
    observationListeners: new Set(),
  });
  const ui = {
    phase: "running" as const,
    powerUp: powerUp(),
    agentTask: null,
    agentLog: [],
    profile: "2.936",
    worldTick: 0,
    planDurableRev: "",
  };
  const controller = useAuthoringController({
    state: ui,
    getWorker: link.getWorker,
    query: link.query,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    setBootedGame: (next) => {
      game = next!;
    },
    flushAutosave: async () => true,
    getAutosaveWrite: async () => true,
    clearAutosave: () => {},
    configForGame: (_project, config) => config,
    getLlmConfig: () => STUB,
    onBehindStorage,
  });
  const autosave = useAutosaveController({
    onBehindStorage,
    state: { resumed: false },
    getBootedGame: () => game,
    getWorker: link.getWorker,
    logAgent: () => {},
    isInstalledGame: () => false,
    bootGame: async () => {},
    bootAuthoredGame: async () => {},
    configForGame: (_project, config) => config,
    // No resume intent is armed in these tests; retirement is unreachable.
    retireFailedRecovery: () => {},
  });
  Object.assign(link.deps, {
    resetScreenState() {},
    cancelPrompt() {},
    handleAutosave() {},
    handleHistoryBatch: async () => true,
    handleHistoryView() {},
    handleFlushed() {},
    handleRestored() {},
    handleSaveSlotRequest: () => "",
    handlePromptRequest: async () => "",
    handleRoomAuthoring: (req: Parameters<typeof controller.handleRoomAuthoring>[0]) =>
      controller.handleRoomAuthoring(req, hooks.agent!, () => {}),
    // As useEngine wires it: the answer is posted, then the room's install is confirmed.
    hostAnswered: () => controller.roomAnswered(),
    getAgentSession: () => null,
    getReplayDriver: () => ({ latest: null }),
    ejectGame() {},
  });
  link.wireWorker(worker as unknown as Worker);
  worker.postMessage({
    type: "boot",
    files,
    words: [],
    autosaveFiles: true,
    authorRooms: hooks.agent !== undefined,
  });
  ctx.fns.stopTimers();
  const tick = hostTicker(ctx, clock);
  tick(hooks.initialTicks ?? 6);
  t.after(() => ctx.fns.stopTimers());
  const settle = () => testScheduler.yield();

  /**
   * The old engine's next autosave: one more resource patched into it, so
   * the autosave carries its container, handed to the autosave controller.
   */
  async function oldEngineAutosave(): Promise<void> {
    ctx.run.engine!.patchResources([{ kind: "logic", num: 3, payload: logic("return;") }]);
    onWorkerMessage(ctx, { type: "flush", id: 99 });
    const message = presentation.findLast((m) => m.type === "autosave");
    assert.ok(message?.type === "autosave" && message.files, "the old engine autosaved its files");
    autosave.handleAutosave(message);
    await autosave.getAutosaveWrite();
  }

  return {
    ctx,
    link,
    ui,
    controller,
    projectId,
    revision,
    game: () => game,
    tick,
    settle,
    behindNotices: () => behindNotices,
    behindStorageNotice,
    oldEngineAutosave,
  };
}

test("an autosave carrying files never writes over another tab's newer save, and says so once", async (t) => {
  const r = await rig(t, "ai-install-autosave-behind");
  // Another tab keeps an edit: storage moves past this tab's booted revision.
  const elsewhere = openContainer(new Map(Object.entries(gameFiles())));
  elsewhere.putResource("picture", 1, picture(4));
  assert.equal(
    await updateAuthoredGameFiles(r.projectId, Object.fromEntries(elsewhere.files)),
    true,
  );
  const newer = (await loadAuthoredGame(r.projectId))!;
  for (let i = 0; i < 2; i++) {
    await r.oldEngineAutosave();
    const stored = (await loadAuthoredGame(r.projectId))!;
    assert.equal(stored.generation, newer.generation, "nothing was written");
    assert.deepEqual(stored.files, newer.files, "the other tab's save stays");
  }
  assert.equal(r.behindNotices(), 1, "the reload is offered once, not on every autosave");
  assert.equal(r.game().behindStorage, true);
});

test("a room written mid-play that the worker declines is saved, never installed, and stays safe from the old engine", async (t) => {
  const room2 = { logic: logic("return;"), picture: picture(2) };
  const r = await rig(t, "ai-install-room", {
    files: gameFiles(true),
    // Open the authoring session before the worker starts its room request.
    initialTicks: 0,
    // The session stages a valid room, but the answer the worker receives
    // does not compile there: it declines the room.
    agent: {
      handle: async (_req, beforeAdopt) => {
        await beforeAdopt?.();
        const { container } = r.controller.getSession()!.state;
        container.putResource("logic", 2, room2.logic);
        container.putResource("picture", 2, room2.picture);
        return "not a room the worker can compile";
      },
    },
  });
  await r.controller.getOrCreateSession(r.game(), STUB);
  // Room 1 walks on into room 2: the worker asks for it, and waits.
  for (let i = 0; i < 20 && r.ctx.run.hostRequests.hostRequestOutstanding === null; i++) r.tick();
  assert.equal(r.ctx.run.hostRequests.hostRequestOutstanding?.op, "room");
  await r.behindStorageNotice;

  const saved = (await loadAuthoredGame(r.projectId))!;
  const savedRevision = await gameRevision(saved.files);
  assert.notEqual(savedRevision, r.revision, "the room was saved");
  assert.equal(r.ctx.run.hostRequests.hostRequestOutstanding, null, "the worker got its answer");
  assert.equal(r.game().revision, r.revision, "the booted game stays on what it confirmed");
  assert.equal(r.game().behindStorage, true);
  assert.equal(r.behindNotices(), 1, "the player hears it, with no panel open");
  // The declined room left the player in room 1 behind its message; play on.
  onWorkerMessage(r.ctx, { type: "dismissPrint" });
  r.tick(2);

  await r.oldEngineAutosave();
  const after = (await loadAuthoredGame(r.projectId))!;
  assert.equal(after.generation, saved.generation, "no old-engine autosave was written");
  assert.deepEqual(after.files, saved.files);
});
