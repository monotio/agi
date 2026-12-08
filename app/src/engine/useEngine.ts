import type { PcDisplay } from "../../../src/runtime/display.ts";
import { requireProjectId } from "../../../src/gameIdentity.ts";
import type { createExecutionDebugLink } from "./executionDebugLink.ts";
import type * as PlayerSentenceTools from "../project/playerSentences.ts";
import type { PlayerSentence } from "../project/playerSentences.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import type { ProjectCommitMetadata } from "../../../src/authoring/projectHistoryData.ts";
import type { ProjectSession, PendingProjectRestart } from "../project/projectSession.ts";
import type { HistoryBoot } from "../../../src/agent/history.ts";
import { base64ToBytes } from "../project/bytes.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import type { AgentHandler, LlmRequest } from "../agent/hostRequests.ts";
import {
  computed,
  effectScope,
  getCurrentScope,
  onScopeDispose,
  reactive,
  watch,
  shallowReactive,
  shallowRef,
} from "vue";
import type { createAgentLogger } from "../agent/agentLog.ts";
import type { ReplayObservation } from "../walkthrough/replay.ts";
import { createReplayDriver } from "../walkthrough/useReplayDriver.ts";
import {
  useWalkthroughController,
  createInitialWalkthroughState,
} from "../walkthrough/useWalkthroughController.ts";
import { useInputController, type MenuOp } from "../play/useInputController.ts";
import { useTestRecorder } from "../authoring/useTestRecorder.ts";
import type { useAuthoringController } from "../authoring/useAuthoringController.ts";
import type { LlmConfig } from "../agent/llmClient.ts";
import { useAmigaRegion } from "../settings/amigaRegion.ts";
import { usePcDisplay } from "../settings/pcDisplay.ts";
import type { AgiAudio, AudioMode } from "../audio/AgiAudio.ts";
import { gameplayAudioGesture } from "../audio/audioGesture.ts";
import {
  autosaveKey,
  clearAutosave,
  lastGameKey,
  readAutosave,
  useAutosaveController,
  writeAutosave,
} from "../saves/useAutosaveController.ts";
import { clearCachedGame } from "../project/gameStorage.ts";
import { resolveProgressTarget } from "../project/progressBinding.ts";
import { createProjectPublication } from "./projectPublication.ts";
import {
  adoptStoredProject,
  advanceAuthoring,
  ResourceCommitError,
  STALE_SAVE_MESSAGE,
  PROJECT_REMOVED_MESSAGE,
  watchProjectWrites,
} from "../project/projectTransaction.ts";
import { createProgressOwnership } from "../saves/progressOwnership.ts";
import { withCheckpointLock } from "../saves/gameProgress.ts";
import { clearGameSaves } from "../saves/gameSaves.ts";
import { writeResumePointer } from "../saves/resumePointer.ts";
import { removeMapSidecar } from "../world/roomMapStore.ts";
import type { BootedGame, Frame, ProjectId } from "../project/gameTypes.ts";
export type { BootedGame, Frame, ProjectId };

import { usePromptController } from "../play/usePromptController.ts";
import { useSaveSlotController } from "../saves/useSaveSlotController.ts";
import { discoverInstalledGames } from "../library/gameDiscovery.ts";
import { useWorkerLink } from "./useWorkerLink.ts";
import type { useHistoryController } from "../history/useHistoryController.ts";
import type { useHistoryView } from "../history/useHistoryView.ts";
import { freshHistoryView, modalWaitsOnClock } from "./useEngineTypes.ts";
import { useStartOverNote } from "../history/useStartOverNote.ts";
import type { TransportModel } from "../history/useTransport.ts";
import { useGameLifecycle } from "./useGameLifecycle.ts";
import { createPauseHolds } from "./pauseHolds.ts";
import { createRuntimePauseLeaseAcquire } from "./runtimePauseLease.ts";
import { createStartOver } from "./startOver.ts";
import { createAiConfigUpdater } from "./aiConfigUpdate.ts";
import type { useEngineDebug } from "./useEngineDebug.ts";
import type { useRoomMap } from "../world/useRoomMap.ts";
import type { WorkerInbound, WorkerQueryPayload, WorkerControl } from "../worker/workerProtocol.ts";
import type { PlayHereTarget } from "../../../src/runtime/playHere.ts";
import type { HistoryBatch } from "../../../src/agent/history.ts";
export type { ModalKind, TextHook, EngineState } from "./useEngineTypes.ts";
import type { EngineState, TextHook } from "./useEngineTypes.ts";

export { autosaveKey, lastGameKey, readAutosave, writeAutosave };
export type { AutosaveRecord } from "../saves/useAutosaveController.ts";

/**
 * Forget a library game completely: its project body and conversation, its
 * checkpoint, its numbered saves and the resume pointer. Game IDs are
 * deterministic, so anything left behind would resurface on the next import.
 */
export async function removeLibraryGame(projectId: ProjectId): Promise<void> {
  await clearCachedGame(projectId);
  await clearAutosave(projectId);
  clearGameSaves(localStorage, projectId);
  removeMapSidecar(localStorage, projectId);
}

/**
 * The composition root: constructs the controllers, wires the function
 * tables, and returns the engine API. The bodies live in
 * useWorkerLink.ts (worker lifetime and message dispatch),
 * useGameLifecycle.ts (boot/eject/shutdown/export) and
 * useEngineDebug.ts (inspector queries).
 */
export function useEngine(
  onFrame: (frame: Frame) => void,
  engineOptions?: {
    onPromptType?: (text: string) => void;
    flushWorkspace?: () => Promise<void>;
    pendingEditorChanges?: () => boolean;
    /** A new engine replaced the game, or the game was left: drop its picture. */
    onScreenReset?: () => void;
    onAppearance?: (
      id: string | null,
      files?: ReadonlyMap<string, Uint8Array>,
      pcDisplay?: PcDisplay,
    ) => void;
  },
) {
  let projectMode: "create" | "play" = "play";
  let projectModeChange = 0;
  let projectSession: ProjectSession | null = null;
  let projectSessionOpening: string | undefined;
  let projectSessionOpeningTask: Promise<void> | undefined;
  let projectSessionOpeningError: unknown;
  let conversationTransition:
    { game: BootedGame; worker: Worker | null; task: Promise<boolean>; retire(): void } | undefined;
  let conversationProjectOpening:
    { game: BootedGame; worker: Worker | null; task: Promise<ProjectSession | null> } | undefined;
  const pendingProjectRestart = shallowRef<PendingProjectRestart | null>(null);
  let projectOpenEpoch = 0;
  let audio: AgiAudio | null = null;
  let detachAudioGesture: (() => void) | null = null;
  let engineDisposed = false;
  const amigaSettings = useAmigaRegion();
  const pcDisplaySettings = usePcDisplay();

  let audioLoading: Promise<AgiAudio> | undefined;

  const state = reactive<EngineState>({
    agentTask: null,
    roomGeneration: null,
    loading: null,
    leaving: false,
    controls: [],
    inputEnabled: false,
    inputReady: false,
    holdToMove: false,
    menuAvailable: false,
    waitingForKey: false,
    gameEdit: null,
    phase: "idle",
    error: "",
    genesisStarter: null,
    status: "",
    textMode: false,
    modal: null,
    rows: [],
    installedGames: null,
    profile: null,
    profileKind: null,
    agentLog: [],
    omittedLogEntries: 0,
    shake: null,
    pcDisplay: "ega",
    amigaRegion: "ntsc",
    prompt: null,
    soundPlaying: false,
    soundMuted: false,
    soundLocked: false,
    soundMode: "tandy",
    paused: false,
    powerUp: {
      mode: "remix",
      messages: [],
      open: false,
      needsConfig: false,
      busy: false,
      feedStart: 0,
      feedStartSeq: 1,
      reply: "",
      room: 0,
      error: "",
    },
    resumed: false,
    checkpointProblem: "",
    startOverNote: false,
    gameEnded: null,
    otherTab: false,
    returnProblem: "",
    returnNote: null,
    entryProblem: "",
    conversationTransitioning: false,
    staleTab: false,
    projectRemoved: false,
    recording: { active: false, starting: false, error: "" },
    historyPending: 0,
    historyUnsaved: null,
    historyBlocked: null,
    historyRetry: null,
    historyView: freshHistoryView(),
    walkthrough: createInitialWalkthroughState(),
    debugObjects: [],
    debugTrace: [],
    debugTraceDropped: 0,
    roomJournal: [],
    patchTick: 0,
    worldTick: 0,
    planDurableRev: "",
    showObjView: null,
    debugChannels: { ownership: false, objects: false, trace: false, picture: false },
    debugConsumers: {
      dock: false,
      overlay: false,
      inspect: false,
      exploded: false,
      trace: false,
    },
  });

  let activeWalkthroughSession = 0;
  let walkthroughAbort: () => void = () => {};
  let activeLlmConfig: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };
  const urlReplaySeedText =
    import.meta.env.MODE === "test" ? new URLSearchParams(location.search).get("replaySeed") : null;
  const urlReplaySeed = urlReplaySeedText === null ? null : Number(urlReplaySeedText);
  let activeReplaySeed: number | null =
    urlReplaySeed !== null && Number.isInteger(urlReplaySeed) ? urlReplaySeed : null;
  let activeReplayRngVersion: 1 | 2 = 1;
  const observationListeners = new Set<(obs: ReplayObservation) => void>();

  let logger: ReturnType<typeof createAgentLogger> | undefined;
  let loggerLoading: Promise<void> | undefined;
  const pendingLog: Parameters<ReturnType<typeof createAgentLogger>["logAgent"]>[] = [];
  const logAgent: ReturnType<typeof createAgentLogger>["logAgent"] = (...entry) => {
    if (logger) return logger.logAgent(...entry);
    pendingLog.push(entry);
    loggerLoading ??= import("../agent/agentLog.ts").then(({ createAgentLogger }) => {
      logger = createAgentLogger(state);
      for (const entry of pendingLog.splice(0)) logger.logAgent(...entry);
    });
  };
  function clearAgentLog(): void {
    pendingLog.length = 0;
    logger?.clearAgentLog();
  }
  function releaseAgentAudioPreviews(): void {
    logger?.releaseAgentAudioPreviews();
  }
  const promptController = usePromptController({ state, logAgent });
  watch(
    () => state.prompt,
    (prompt, prior) => {
      if (prior && !prompt) state.entryProblem = "";
    },
  );
  const saveSlotController = useSaveSlotController({
    getBootedGame: () => lifecycle.getBootedGame(),
    getWriterGeneration: () => progressOwnership.generation(),
    logAgent,
  });

  function cancelPendingPrompts(): void {
    promptController.cancelPrompt();
  }

  // The map subscribes to the live room across cycles, restores and replay.
  // Keep the heartbeat fields reactive without proxying their payloads.
  const hook = shallowReactive<TextHook>({
    rows: [],
    modal: null,
    textMode: false,
    profile: null,
    profileKind: null,
    paused: false,
    pcDisplay: "ega",
    cycle: 0,
    frame: 0,
    autosave: -1,
    room: 0,
    egoX: 0,
    egoY: 0,
  });

  const link = useWorkerLink({
    state,
    hook,
    get audio() {
      return audio;
    },
    onFrame,
    logAgent,
    getBootedGame: () => lifecycle.getBootedGame(),
    getActiveWalkthroughSession: () => activeWalkthroughSession,
    observationListeners,
    onBehindStorage: tellBehindStorage,
  });
  const { pauseEngine, resumeEngine, resetPauseOwners, pauseOwners } = createPauseHolds({
    post: (paused) =>
      link.getWorker()?.postMessage({ type: "pause", paused } satisfies WorkerInbound),
    audio: { setPaused: (paused) => audio?.setPaused(paused) },
    state,
  });
  const progressOwnership = createProgressOwnership({
    storage: localStorage,
    owner: crypto.randomUUID(),
    lock: withCheckpointLock,
    changed(lost) {
      state.checkpointProblem = "";
      state.otherTab = lost;
      link.getWorker()?.postMessage({
        type: "playOwner",
        active: !lost,
        generation: progressOwnership.lastGeneration(),
        epoch: progressOwnership.epoch(),
      } satisfies WorkerInbound);
      if (lost) pauseEngine("otherTab");
      else resumeEngine("otherTab");
    },
  });
  const observeOwner = (event: StorageEvent) => progressOwnership.observe(event.key);
  window.addEventListener("storage", observeOwner);
  if (getCurrentScope())
    onScopeDispose(() => {
      engineDisposed = true;
      detachAudioGesture?.();
      detachAudioGesture = null;
      if (audio !== null) {
        void audio.close();
      } else {
        const staged = gameplayAudioGesture.take();
        if (
          staged &&
          staged.context.state !== "closed" &&
          typeof staged.context.close === "function"
        )
          void Promise.resolve(staged.context.close()).catch(() => {});
      }
      state.soundLocked = false;
      window.removeEventListener("storage", observeOwner);
      progressOwnership.close();
    });
  const acquireRuntimePauseLease = createRuntimePauseLeaseAcquire({
    getWorker: () => link.getWorker(),
    pause: pauseEngine,
    resume: resumeEngine,
    readState: () => link.query("state"),
  });

  const input = useInputController({
    getWorker: link.getWorker,
    isSeeking: () => state.walkthrough.seeking,
    isHoldToMove: () => state.holdToMove,
    logAgent,
    getActiveWalkthroughSession: () => activeWalkthroughSession,
  });
  const { sendInput, sendEdit, sendDirection, sendKey, sendClick, sendMenu, sendJoystick } = input;
  const startOverNote = useStartOverNote(state);

  let executionDebug: ReturnType<typeof createExecutionDebugLink> | undefined;
  let executionDebugLoading: Promise<ReturnType<typeof createExecutionDebugLink>> | undefined;
  function loadExecutionDebug(): Promise<ReturnType<typeof createExecutionDebugLink>> {
    executionDebugLoading ??= import("./executionDebugLink.ts").then(
      ({ createExecutionDebugLink }) => {
        executionDebug = createExecutionDebugLink(link.query);
        link.deps.handleDebugEvent = executionDebug.handle;
        return executionDebug;
      },
    );
    return executionDebugLoading;
  }
  let debug: ReturnType<typeof useEngineDebug> | undefined;
  async function loadEngineDebug(): Promise<ReturnType<typeof useEngineDebug>> {
    if (!debug) {
      const { useEngineDebug } = await import("./useEngineDebug.ts");
      debug ??= useEngineDebug({ state, link });
    }
    return debug;
  }

  const replayDriver = createReplayDriver({
    query: link.query,
    post: (msg) => link.getWorker()?.postMessage(msg),
    sendKey: (code, sessionId) => sendKey(code, sessionId),
    sendDirection: (dir, sessionId) => sendDirection(dir, sessionId),
    submitPrompt: (text) => promptController.submitPrompt(text),
    setPromptEcho: (text) => engineOptions?.onPromptType?.(text),
    isPromptPending: () => promptController.isPromptPending(),
    getActiveWalkthroughSession: () => activeWalkthroughSession,
    getLatestFrame: link.getLatestFrame,
    observationListeners,
  });
  // Test/debug automation surface; dev and e2e only, never in production builds.
  if (import.meta.env?.DEV) {
    window.__AGI_REPLAY__ = replayDriver;
    (window as unknown as { __AGI_STATE__: EngineState }).__AGI_STATE__ = state;
    window.__AGI_FRAME__ = link.getLatestFrame;
    (window as unknown as { __AGI_PROJECT__: unknown }).__AGI_PROJECT__ = {
      getSession: () => projectSession,
      getWorker: link.getWorker,
      query: link.query,
    };
  }

  /**
   * Storage moved past the running game, found by a refused autosave or
   * another tab's notice: the Agent says so and offers Reload game, as a
   * refused turn does, and the stage's note says it while it is closed.
   */
  function tellBehindStorage(): void {
    state.checkpointProblem = "";
    projectSession?.stopWrites();
    autosaveController.handleRecoveryError(STALE_SAVE_MESSAGE);
    logAgent("error", STALE_SAVE_MESSAGE);
    state.powerUp.error = STALE_SAVE_MESSAGE;
    state.powerUp.offerReload = true;
    state.staleTab = true;
  }

  /**
   * The running game's project was removed in another tab: nothing more is
   * stored for it (BootedGame.removed) and no reload brings it back. The
   * stage's one note says so with Download game and Back to games, and the
   * Agent says the same without a reload offer. The timeline it can
   * no longer store is not owed: its retry banner goes.
   */
  function tellRemoved(): void {
    state.checkpointProblem = "";
    projectSession?.stopWrites("removed");
    autosaveController.handleRecoveryError(PROJECT_REMOVED_MESSAGE);
    logAgent("error", PROJECT_REMOVED_MESSAGE);
    state.powerUp.error = PROJECT_REMOVED_MESSAGE;
    state.powerUp.offerReload = false;
    state.staleTab = false;
    state.projectRemoved = true;
    historyController?.forgetRemovedGame();
  }

  const autosaveController = useAutosaveController({
    state,
    // The worker grants the run before the editor modules finish loading.
    // Checkpoints keep that owner while its project session opens.
    getRunScope: () => projectSessionOpening ?? projectSession?.runToken,
    getWriterGeneration: () => progressOwnership.generation(),
    getBootedGame: () => lifecycle.getBootedGame(),
    getWorker: link.getWorker,
    async prepareCheckpoint(game, files, checkpointRevision) {
      const session = projectSession;
      if (session === null) return "legacy";
      if ((await session.prepareCheckpoint(checkpointRevision)) === "not_ready") return "not_ready";
      const revision = session.model.capture().lastAdmissibleBuild!.identity.revision;
      if (checkpointRevision !== undefined && checkpointRevision !== revision) return "refused";
      if (files !== undefined && computeResourceRevision(files) !== revision) return "refused";
      return session === projectSession &&
        lifecycle.getBootedGame() === game &&
        session.model.capture().lastAdmissibleBuild!.identity.revision === revision
        ? "owned"
        : "refused";
    },
    onAutosaveStored: (cycle) => {
      hook.autosave = cycle;
      link.publishHook();
    },
    onAutosaveRestored: (room, egoX, egoY) => {
      hook.room = room;
      hook.egoX = egoX;
      hook.egoY = egoY;
      link.publishHook();
    },
    onBehindStorage: tellBehindStorage,
    onRemoved: tellRemoved,
    logAgent,
    isInstalledGame: (target) => lifecycle.isInstalledGame(target),
    bootGame: (target, carrier) => lifecycle.bootGame(target, carrier),
    bootInstalledFresh: (selected, admission) => lifecycle.bootInstalledFresh(selected, admission),
    bootAuthoredGame: (template, config, bootOptions) =>
      lifecycle.bootAuthoredGame(template, config, bootOptions),
    configForGame: (projectId, config) => lifecycle.configForGame(projectId, config),
    // A refused or unanswered restore retires the armed worker through the
    // lifecycle's own seam: terminate, drain, error surface — the slot's
    // checkpoint and pointer stay exactly as they were.
    retireFailedRecovery: (game, message) => lifecycle.retireFailedRecovery(game, message),
  });

  link.deps.projectClosed = (preservePlayOwnership) => {
    projectModeChange++;
    retireConversationTransition();
    if (!preservePlayOwnership) progressOwnership.close();
    executionDebug?.reset();
    projectOpenEpoch++;
    projectSession?.dispose();
    projectSession = null;
    pendingProjectRestart.value = null;
  };
  link.deps.playOwnershipRetained = () => {
    const active = progressOwnership.generation() !== undefined;
    state.checkpointProblem = "";
    state.otherTab = !active;
    if (active) resumeEngine("otherTab");
    else pauseEngine("otherTab");
    link.getWorker()?.postMessage({
      type: "playOwner",
      active,
      generation: progressOwnership.lastGeneration(),
      epoch: progressOwnership.epoch(),
    } satisfies WorkerInbound);
  };
  async function openSession(
    grant: Extract<WorkerControl, { type: "booted" }>["projectAdmission"],
  ): Promise<void> {
    const openedGame = lifecycle.getBootedGame();
    const worker = link.getWorker();
    if (grant !== undefined && projectSessionOpening === grant.runToken) {
      await projectSessionOpeningTask;
      return;
    }
    if (grant === undefined || projectSession?.runToken === grant.runToken) return;
    const epoch = ++projectOpenEpoch;
    if (
      grant === undefined ||
      openedGame?.authoredGame === undefined ||
      openedGame.projectId === undefined ||
      openedGame.historyLifetime == null
    )
      return;
    let game: BootedGame = openedGame;
    const current = () =>
      projectOpenEpoch === epoch &&
      lifecycle.getBootedGame() === game &&
      link.getWorker() === worker &&
      !game.removed &&
      !game.behindStorage;
    projectSessionOpening = grant.runToken;
    projectSessionOpeningError = undefined;
    const opening = Promise.all([
      import("../project/projectSession.ts"),
      import("./mainProjectAdmission.ts"),
    ])
      .then(async ([{ openProjectSession }, { createMainProjectAdmission }]) => {
        if (!current()) return;
        // A room can finish while these modules load. Open the confirmed
        // stored body, including its files, source claims and generation. A
        // session already open for this game opened on it and checks each
        // write's generation, so a publish may still be saving: storage is
        // not asked again.
        if (!game.installed && !(projectSession && !projectSession.closed)) {
          await adoptStoredProject(game, STALE_SAVE_MESSAGE);
          if (!current()) return;
        }
        const admission = createMainProjectAdmission({
          ...grant,
          query: link.query,
          current,
          waitForContinue: () => executionDebug?.waitForContinue(),
          acceptedImage: () => projectSession?.model.capture().lastAdmissibleBuild,
        });
        projectSession = openProjectSession({
          data: game.authoredGame!,
          lifetime: game.historyLifetime!,
          ...(game.installed && game.progressTarget
            ? { forkParent: game.progressTarget.identity }
            : {}),
          admission,
          current,
          ...createProjectPublication({
            getGame: () => game,
            setGame(next) {
              game = next;
              lifecycle.setBootedGame(game);
            },
            state,
            current,
            progressOwnership,
            autosaveController,
            hook,
            publishHook: link.publishHook,
            useGameFiles: (files) => audio?.useGameFiles(files),
            admitted(outcome) {
              roomMap.value?.projectImageAdmitted(outcome.patchGeneration);
              const frame = link.getLatestFrame();
              if (frame !== null) roomMap.value?.observeFrame(frame);
            },
          }),
          saved(data, _lifetime, generation) {
            if (current()) {
              advanceAuthoring(game, data.authoringState, data.workspace);
              if (game.authoredGame) game.authoredGame.generation = generation;
            }
          },
          checkpointReady() {
            if (current() && !game.installed) void autosaveController.flushAutosave();
          },
          roomGenerationChanged(enabled) {
            if (!current()) return;
            link.getWorker()?.postMessage({ type: "authorRooms", enabled } satisfies WorkerInbound);
            state.patchTick++;
          },
          changed() {
            if (current()) {
              state.status = projectSession?.saveStatus().message ?? "";
              pendingProjectRestart.value = projectSession?.pendingRestart ?? null;
            }
          },
        });
        state.patchTick++;
        if ((await projectSession.ready) && current()) void autosaveController.flushAutosave();
      })
      .catch((error: unknown) => {
        if (
          projectOpenEpoch !== epoch ||
          lifecycle.getBootedGame() !== game ||
          link.getWorker() !== worker
        )
          return;
        projectSessionOpeningError = error;
        if (error instanceof ResourceCommitError && error.behindStorage) {
          if (error.removed) tellRemoved();
          else tellBehindStorage();
        } else state.status = String(error instanceof Error ? error.message : error);
      })
      .finally(() => {
        if (projectSessionOpening === grant.runToken) projectSessionOpening = undefined;
      });
    projectSessionOpeningTask = opening;
    await opening;
  }

  async function ensureConversationProject(): Promise<ProjectSession | null> {
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    if (!game || game.installed) return null;
    if (conversationProjectOpening?.game === game && conversationProjectOpening.worker === worker)
      return conversationProjectOpening.task;
    if (projectSession) {
      await projectSession.ready;
      return projectSession;
    }
    const opening = { game, worker, task: acquireConversationProject(game, worker) };
    conversationProjectOpening = opening;
    try {
      return await opening.task;
    } finally {
      if (conversationProjectOpening === opening) conversationProjectOpening = undefined;
    }
  }

  async function acquireConversationProject(
    game: BootedGame,
    worker: Worker | null,
  ): Promise<ProjectSession | null> {
    if (!game.authoredGame)
      throw new Error("The project is unavailable. Reopen the game to continue.");
    if (
      !game.installed &&
      game.authoredGame.projectHistory === undefined &&
      !(projectSession && !projectSession.closed)
    ) {
      try {
        await adoptStoredProject(game, STALE_SAVE_MESSAGE);
        if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
      } catch (error) {
        if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
        if (error instanceof ResourceCommitError && error.behindStorage) {
          if (error.removed) tellRemoved();
          else tellBehindStorage();
        }
        throw error;
      }
    }
    const data = game.authoredGame;
    const reply = await link.query("projectCreate", {
      progressMode: "play",
      ...(data.workspace ? { documents: data.workspace } : {}),
      ...(data.projectHistory ? { history: data.projectHistory } : {}),
    });
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
    if (!reply.grant) throw new Error(reply.reason ?? "The project conversation could not open.");
    await openSession(reply.grant);
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
    if (projectSessionOpeningError !== undefined) throw projectSessionOpeningError;
    return projectSession;
  }
  async function adoptHistorySession(game: BootedGame, boot: HistoryBoot, snapshot: unknown) {
    const worker = link.getWorker();
    const editable = projectSession !== null || projectMode === "create";
    const { loadAuthoredGame } = await import("../project/gameStorage.ts");
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (!editable || game.installed || !game.projectId) {
      const controller = await loadAuthoringController();
      await controller.adoptSessionState(game, boot, snapshot);
      // The legacy adoption writes the body; a later Create must open that generation.
      if (game.projectId && !game.installed && lifecycle.getBootedGame() === game)
        game.authoredGame = (await loadAuthoredGame(game.projectId)) ?? game.authoredGame;
      return;
    }
    projectOpenEpoch++;
    projectSession?.dispose();
    projectSession = null;
    pendingProjectRestart.value = null;
    const data = await loadAuthoredGame(game.projectId);
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (data === null) throw new Error("The saved project is missing. Reopen the game.");
    const [
      { readProjectWorkspace },
      { historyProjectDocuments },
      { readProjectDocuments },
      { diffProjectDocuments },
      { detectProfile },
    ] = await Promise.all([
      import("../../../src/authoring/projectWorkspace.ts"),
      import("../history/historyProject.ts"),
      import("../../../src/authoring/projectDocuments.ts"),
      import("../../../src/authoring/projectContent.ts"),
      import("../../../src/runtime/profile.ts"),
    ]);
    const files = Object.fromEntries(
      Object.entries(boot.files).map(([name, bytes]) => [name, base64ToBytes(bytes)]),
    );
    const recordedDocuments = boot.project
      ? readProjectWorkspace(boot.project.documents)
      : readProjectDocuments({
          files,
          profileId: detectProfile(new Map(Object.entries(files)), boot.profile).id,
        }).documents;
    const documents = historyProjectDocuments(
      recordedDocuments,
      data.workspace ? readProjectWorkspace(data.workspace) : {},
    );
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    const reply = await link.query("projectCreate", { progressMode: projectMode });
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (!reply.grant) throw new Error(reply.reason ?? "Open this game in Create to edit it.");
    game.authoredGame = data;
    await openSession(reply.grant);
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    const session = projectSession as ProjectSession | null;
    if (session === null)
      throw new Error("The adopted project could not be opened. Reopen the game.");
    const changes = diffProjectDocuments(session.model.capture().documents(), documents);
    if (changes.length > 0) {
      const result = await session.submit({
        proposal: session.model.propose(session.model.capture(), "Resume from here", changes),
        label: "Resume from here",
        origin: "history",
        author: "creator",
      });
      if (result.status !== "committed")
        throw new Error("The adopted project could not be saved. Reopen the game.");
      await session.flush();
    }
  }
  const playerSentences = shallowRef<readonly PlayerSentence[]>([]);
  let sentenceTools: typeof PlayerSentenceTools | undefined;
  let triedProject = "";
  const pendingSentences: Omit<PlayerSentence, "count">[] = [];
  function loadTried(): void {
    if (!sentenceTools) return;
    const project = lifecycle.getBootedGame()?.projectId ?? "";
    if (project === triedProject) return;
    triedProject = project;
    playerSentences.value = project ? sentenceTools.readPlayerSentences(project) : [];
  }
  async function loadPlayerSentences(): Promise<void> {
    sentenceTools ??= await import("../project/playerSentences.ts");
    loadTried();
    for (const entry of pendingSentences.splice(0))
      playerSentences.value = sentenceTools.recordPlayerSentence(playerSentences.value, entry);
    if (triedProject) sentenceTools.savePlayerSentences(triedProject, playerSentences.value);
  }
  link.deps.missedSentence = (msg) => {
    if (projectMode !== "create") return;
    if (!sentenceTools) {
      pendingSentences.push({ text: msg.text, room: msg.room, unknown: msg.unknown });
      void loadPlayerSentences();
      return;
    }
    loadTried();
    playerSentences.value = sentenceTools.recordPlayerSentence(playerSentences.value, msg);
    if (triedProject) sentenceTools.savePlayerSentences(triedProject, playerSentences.value);
  };
  link.deps.projectBooted = (msg) => {
    openSession(msg.projectAdmission);
    playerSentences.value = [];
    pendingSentences.length = 0;
    triedProject = "";
    loadTried();
    link.getWorker()?.postMessage({
      type: "observeSentences",
      enabled: projectMode === "create",
    } satisfies WorkerInbound);
  };

  // Another tab committing a newer revision of the running project marks it
  // behind at once, not at its next refused write; removing it stops every
  // write for it.
  const stopWatchingWrites = watchProjectWrites({
    getBootedGame: () => lifecycle.getBootedGame(),
    onBehindStorage: tellBehindStorage,
    onRemoved: tellRemoved,
  });
  if (getCurrentScope()) onScopeDispose(stopWatchingWrites);

  let historyController: ReturnType<typeof useHistoryController> | undefined;

  let authoringController: ReturnType<typeof useAuthoringController> | null = null;
  let authoringLoading: Promise<ReturnType<typeof useAuthoringController>> | undefined;
  function loadAuthoringController(): Promise<ReturnType<typeof useAuthoringController>> {
    authoringLoading ??= import("../authoring/useAuthoringController.ts").then(
      ({ useAuthoringController }) => {
        authoringController = useAuthoringController({
          state,
          getProjectSession: () => projectSession,
          ensureProjectSession: ensureConversationProject,
          getConversationMode: () => projectMode,
          getWorker: link.getWorker,
          query: link.query,
          awaitPatched: link.awaitPatched,
          logAgent,
          readFrames: async (req) => (await loadEngineDebug()).readFrames(req),
          pauseEngine,
          resumeEngine,
          getBootedGame: () => lifecycle.getBootedGame(),
          setBootedGame: (game) => lifecycle.setBootedGame(game),
          flushAutosave: () => autosaveController.flushAutosave(),
          getAutosaveWrite: () => autosaveController.getAutosaveWrite(),
          clearAutosave,
          onRemixCreated: (remixProjectId) => {
            // The remix boot already installed and bound the saved body's physical
            // target; the resume pointer names that exact locator — but only while
            // the slot still holds the project this callback reports. A completion
            // for a world that was replaced since writes nothing and resets nothing.
            const booted = lifecycle.getBootedGame();
            const target =
              booted !== null && !booted.installed && booted.projectId === remixProjectId
                ? resolveProgressTarget(booted)
                : null;
            if (target?.kind !== "project" || target.project !== remixProjectId) return;
            writeResumePointer(localStorage, target.locator);
            autosaveController.reset();
            hook.autosave = -1;
          },
          configForGame: (projectId, config) => lifecycle.configForGame(projectId, config),
          getLlmConfig: () => activeLlmConfig,
          getRoomNotes: (room) => roomMap.value?.noteIntentFor(room) ?? [],
          onBehindStorage: tellBehindStorage,
        });
        return authoringController;
      },
    );
    return authoringLoading;
  }

  const testRecorder = useTestRecorder({
    state,
    getWorker: link.getWorker,
    query: link.query,
    logAgent,
    getBootedGame: () => lifecycle.getBootedGame(),
    getProjectSession: () => projectSession,
    flushAutosave: () => autosaveController.flushAutosave(),
  });

  link.deps.recordingReset = () => {
    testRecorder.reset();
    state.recording.error = "Game run changed. Start Playtest to record the current run.";
  };

  const lifecycle = useGameLifecycle({
    getAmigaRegion: () => amigaSettings.region.value,
    getPcDisplay: () => pcDisplaySettings.display.value,
    state,
    hook,
    get audio() {
      return audio;
    },
    logAgent,
    link,
    autosave: autosaveController,
    get authoring() {
      return authoringController;
    },
    ensureAuthoring: loadAuthoringController,
    prepareRun,
    testRecorder,
    promptCancel: cancelPendingPrompts,
    releaseAgentAudioPreviews,
    pauseEngine,
    resumeEngine,
    resetPauseOwners,
    resetHistoryView: () => {
      historyView?.resetHistoryView();
      startOverNote.hide();
    },
    onScreenReset: () => engineOptions?.onScreenReset?.(),
    onAppearance: (id, files) =>
      engineOptions?.onAppearance?.(id, files, pcDisplaySettings.display.value),
    stopHistoryWriter: () => historyController?.stopWriterRenewal(),
    pendingEditorChanges: () =>
      (engineOptions?.pendingEditorChanges?.() ?? false) ||
      (projectSession?.pendingChanges ?? false),
    flushProject: async () => {
      if (projectSession?.saveStatus().state === "conflict") return;
      await engineOptions?.flushWorkspace?.();
      const session = projectSession;
      if (session === null) return;
      await session.flush();
      if (session.saveStatus().state !== "saved") throw new Error(session.saveStatus().message);
    },
    getProjectMode: () => projectMode,
    getSessionId: () => activeWalkthroughSession,
    nextSessionId: () => ++activeWalkthroughSession,
    acquirePlayOwnership: async (game) => {
      const target = resolveProgressTarget(game);
      if (target) await progressOwnership.acquire(target);
    },
    getActiveReplayRngVersion: () => activeReplayRngVersion,
    getActiveReplaySeed: () => activeReplaySeed,
    setActiveReplaySeed: (seed) => {
      activeReplaySeed = seed;
    },
    setActiveLlmConfig: (config) => {
      activeLlmConfig = config;
    },
    getActiveLlmConfig: () => activeLlmConfig,
    abortWalkthrough: () => walkthroughAbort(),
    drainHistoryCommits: async () => {
      await historyController?.drainHistoryCommits();
    },
  });

  // The wire dispatches to controllers that did not exist when the link was
  // constructed; filling the table now keeps construction acyclic.
  Object.assign(link.deps, {
    resetScreenState: lifecycle.resetScreenState,
    cancelPrompt: cancelPendingPrompts,
    handleAutosave: autosaveController.handleAutosave,
    // The transport's live axis tracks every posted batch — the timeline's
    // LIVE endpoint moves with play whether or not the commit has landed.
    handleHistoryBatch: (msg: { epoch: number; batch: HistoryBatch; profile?: ProfileId }) => {
      historyView!.observeBatch(msg.batch);
      return historyController!.handleHistoryBatch(msg);
    },
    handleFlushed: autosaveController.handleFlushed,
    handleRestored: autosaveController.handleRestored,
    handleRecoveryError: autosaveController.handleRecoveryError,
    handleSaveSlotRequest: saveSlotController.handleSaveSlotRequest,
    handlePromptRequest: promptController.handlePromptRequest,
    handleRoomAuthoring: (req: LlmRequest, agent: AgentHandler) =>
      loadAuthoringController().then((controller) =>
        controller.handleRoomAuthoring(req, agent, (dir) => sendDirection(dir)),
      ),
    // The room answer's authoring checkpoint posts after the hostAnswer —
    // the tape records the state after the cause that produced it — and
    // the saved room's install confirmation reads the game back after it.
    hostAnswered: (req: LlmRequest) => {
      if (req.op === "room") authoringController?.roomAnswered();
    },
    getAgentSession: () => authoringController?.getSession() ?? null,
    getReplayDriver: () => replayDriver,
    gameQuit: () => void lifecycle.gameQuit(),
    observeCycle: startOverNote.observeCycle,
    observeRoom: startOverNote.observeRoom,
  });

  async function discoverGames(): Promise<void> {
    state.installedGames = await discoverInstalledGames();
  }

  /**
   * A tap on the engine's open modal; the worker resumes ticking. With the
   * tap's screen pixel, an Amiga confirmation gadget under it is selected.
   */
  function dismissModal(point?: { x: number; y: number }): void {
    // The original reads no input while it shakes the screen or dissolves a picture in.
    if (state.modal === null || modalWaitsOnClock(state.modal)) return;
    link
      .getWorker()
      ?.postMessage({ type: "dismissPrint", ...(point ?? {}) } satisfies WorkerInbound);
  }

  /** Player submitted (or cancelled) the blocking prompt modal. */
  function submitPrompt(value: string, cancelled = false): void {
    promptController.submitPrompt(value, cancelled);
  }

  /**
   * Play here: the live game jumps to a room with ego's baseline at (x, y),
   * keeping its flags (app/src/worker/playHere.ts). The jump runs under its
   * own pause hold; any other owner's hold keeps the game frozen after it.
   */
  async function playHere(target: PlayHereTarget): Promise<WorkerQueryPayload["playHere"]> {
    pauseEngine("playHere");
    try {
      return await link.query("playHere", { room: target.room, x: target.x, y: target.y });
    } finally {
      resumeEngine("playHere");
    }
  }

  async function visitRoom(room: number | "back"): Promise<WorkerQueryPayload["playHere"]> {
    pauseEngine("stageVisit");
    try {
      return await link.query("playHere", {
        room: room === "back" ? 1 : room,
        x: 0,
        y: 0,
        visit: room === "back" ? "back" : "start",
      });
    } finally {
      resumeEngine("stageVisit");
    }
  }

  async function launchRoom(
    room: number,
    launch: NonNullable<Extract<WorkerInbound, { type: "playHere" }>["launch"]> = {},
  ): Promise<WorkerQueryPayload["playHere"]> {
    pauseEngine("roomLaunch");
    try {
      return await link.query("playHere", { room, x: 0, y: 0, launch });
    } finally {
      resumeEngine("roomLaunch");
    }
  }

  /**
   * An open Agent pauses Play, never Create, however it opened: a panel carried
   * into Play pauses the game as opening it there does, and Create's game runs
   * beside it so applied changes show.
   */
  function holdAgentPause(): void {
    const held = pauseOwners().includes("powerUp");
    const wanted = projectMode === "play" && state.powerUp.open;
    if (wanted && !held) pauseEngine("powerUp");
    else if (!wanted && held) resumeEngine("powerUp");
  }
  // An Agent that opens or closes on its own, as a finished map build closes
  // it, follows the same rule; only the Agent's own hold changes.
  watch(() => state.powerUp.open, holdAgentPause);

  let powerUpVisibilityGeneration = 0;
  const openPowerUp: ReturnType<typeof useAuthoringController>["openPowerUp"] = async (...args) => {
    const generation = ++powerUpVisibilityGeneration;
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    const mode = projectMode;
    state.powerUp.open = true;
    try {
      const controller = await loadAuthoringController();
      if (
        generation !== powerUpVisibilityGeneration ||
        lifecycle.getBootedGame() !== game ||
        link.getWorker() !== worker ||
        projectMode !== mode
      )
        return;
      await controller.openPowerUp(...args);
    } catch {
      if (
        generation === powerUpVisibilityGeneration &&
        lifecycle.getBootedGame() === game &&
        link.getWorker() === worker &&
        projectMode === mode
      )
        state.powerUp.error = "Agent could not load. Reload the page and try again.";
    }
  };
  function closePowerUp(): void {
    powerUpVisibilityGeneration++;
    state.powerUp.open = false;
    authoringController?.closePowerUp();
    // A hold taken before the authoring controller loaded ends here.
    if (pauseOwners().includes("powerUp")) resumeEngine("powerUp");
  }
  const submitPowerUp: ReturnType<typeof useAuthoringController>["submitPowerUp"] = async (
    ...args
  ) => {
    const controller = await loadAuthoringController();
    if (!(await conversationTransitionReady()))
      throw new Error("The game changed. Send the request again.");
    return controller.submitPowerUp(...args);
  };

  const startOver = createStartOver({
    state,
    getBootedGame: lifecycle.getBootedGame,
    getWorker: link.getWorker,
    // Every spawned worker session moves this counter, so a boot that
    // replaced the slot mid-operation supersedes the parked call even when
    // the game and target spell out the same.
    getSessionId: () => activeWalkthroughSession,
    sealHistory: lifecycle.sealHistory,
    drainHistoryCommits: async () => {
      await historyController?.drainHistoryCommits();
    },
    pauseEngine,
    resumeEngine,
    selectTarget: (targetKey, booted) => autosaveController.selectProgressTarget(targetKey, booted),
    hasEarlierSession: (targetLocator) =>
      import("../history/historyStorage.ts")
        .then(({ loadTapeOutline }) => loadTapeOutline(targetLocator))
        .then((outline) => outline?.segments.some((segment) => segment.extent > 0) ?? false)
        .catch(() => false),
    // historyView is built by prepareRun, which Start over awaits first.
    prepareTimeline: prepareRun,
    expectStartOver: (expected) => historyView!.expectStartOver(expected),
    bootFresh: (targetKey, config, admission) =>
      autosaveController.startOver(targetKey, config, admission),
    showNote: startOverNote.show,
  });

  /** Undo start over: back to where the earlier session ended. */
  async function undoStartOver(): Promise<boolean> {
    const undone = await historyView!.undoStartOver();
    if (undone) startOverNote.hide();
    return undone;
  }

  const updateAiConfig = createAiConfigUpdater({
    getController: () => authoringController,
    getLoading: () => authoringLoading,
    getOwner: () => ({
      game: lifecycle.getBootedGame(),
      worker: link.getWorker(),
      mode: projectMode,
      modeGeneration: projectModeChange,
      project: projectSession,
      sessionId: activeWalkthroughSession,
    }),
    publish(config, commit) {
      commit?.();
      activeLlmConfig = config;
    },
  });

  const { startTestRecording, stopTestRecording, cancelTestRecording, saveRecordedTest, runTests } =
    testRecorder;

  function loadAudio(): Promise<AgiAudio> {
    audioLoading ??= import("../audio/AgiAudio.ts")
      .then(({ AgiAudio }) => {
        const instance = new AgiAudio({
          mode: state.soundMode,
          muted: state.soundMuted,
          paused: state.paused,
          amigaRegion: amigaSettings.region.value,
          prewarmed: engineDisposed ? null : gameplayAudioGesture.take(),
          onSoundLockChange: (locked) => {
            if (!engineDisposed) state.soundLocked = locked;
          },
        });
        if (engineDisposed) {
          void instance.close();
          return instance;
        }
        audio = instance;
        state.soundLocked = instance.isLocked;
        detachAudioGesture?.();
        detachAudioGesture = gameplayAudioGesture.attach(() => {
          if (!state.paused && !state.soundMuted) instance.unlockFromGesture();
        });
        audio.setPaused(state.paused);
        if (import.meta.env?.DEV)
          (window as unknown as { __AGI_AUDIO__: AgiAudio }).__AGI_AUDIO__ = audio;
        return audio;
      })
      .catch((error: unknown) => {
        audioLoading = undefined;
        throw error;
      });
    return audioLoading;
  }
  function toggleMute(): boolean {
    state.soundMuted = !state.soundMuted;
    audio?.setMuted(state.soundMuted);
    link
      .getWorker()
      ?.postMessage({ type: "soundEnabled", enabled: !state.soundMuted } satisfies WorkerInbound);
    return state.soundMuted;
  }
  function setAudioMode(mode: AudioMode): void {
    state.soundMode = mode;
    audio?.setMode(mode);
    link.getWorker()?.postMessage({
      type: "soundDevice",
      device: mode === "pc-speaker" ? 0 : 1,
    } satisfies WorkerInbound);
  }
  function resumeAudio(): Promise<void> {
    // Create and unlock synchronously inside the gesture before any await,
    // and never block game boot on a pending, rejected, or missing AudioContext.
    if (state.soundMuted) return Promise.resolve();
    if (audio !== null) {
      audio.unlockFromGesture();
      return Promise.resolve();
    }
    if (!state.paused) gameplayAudioGesture.unlock();
    return loadAudio().then(() => undefined);
  }

  const walkthrough = useWalkthroughController({
    state,
    get audio() {
      return audio;
    },
    replayDriver,
    getWorker: link.getWorker,
    getWorkerProfile: () => state.profile,
    getBootedGame: lifecycle.getBootedGame,
    isCurrentGame: (target) =>
      Boolean(
        link.getWorker() &&
        (lifecycle.getBootedGame()?.alias === target ||
          lifecycle.getBootedGame()?.projectId === target ||
          lifecycle.getBootedGame()?.hash === target ||
          lifecycle.getBootedGame()?.folder === target),
      ),
    nextSessionId: () => ++activeWalkthroughSession,
    getActiveSessionId: () => activeWalkthroughSession,
    setActiveReplaySeed: (seed) => {
      activeReplaySeed = seed;
    },
    setActiveReplayRngVersion: (version) => {
      activeReplayRngVersion = version;
    },
    observationListeners,
    cancelPendingPrompts,
    drainPendingQueries: link.drainPendingQueries,
    bootGame: lifecycle.bootGame,
    bootAuthoredGame: lifecycle.bootAuthoredGame,
    configForGame: lifecycle.configForGame,
    ejectGame: lifecycle.ejectGame,
    sendDirection,
    logAgent,
    isInstalledGame: lifecycle.isInstalledGame,
    onWalkthroughReset: () => {
      autosaveController.reset();
    },
  });
  walkthroughAbort = walkthrough.abort;

  const roomMap = shallowRef<ReturnType<typeof useRoomMap> | null>(null);
  const mapScope = effectScope();
  let historyView: ReturnType<typeof useHistoryView> | undefined;
  let mapLoading: Promise<void> | undefined;
  function prepareRun(): Promise<void> {
    mapLoading ??= Promise.all([
      import("../world/useRoomMap.ts"),
      import("../history/useHistoryController.ts"),
      import("../history/useHistoryView.ts"),
      loadAudio(),
    ]).then(([{ useRoomMap }, { useHistoryController }, { useHistoryView }]) => {
      historyController = useHistoryController({
        state,
        getBootedGame: () => lifecycle.getBootedGame(),
        getProfile: () => state.profile,
        scheduleRenewal: (callback, delay) => {
          const timer = setTimeout(callback, delay);
          return () => clearTimeout(timer);
        },
        logAgent,
        retryWorker: () =>
          link.getWorker()?.postMessage({ type: "historyRetry" } satisfies WorkerInbound),
      });
      historyView = useHistoryView({
        state,
        getWorker: link.getWorker,
        query: link.query,
        getBootedGame: () => lifecycle.getBootedGame(),
        pauseEngine,
        resumeEngine,
        drainHistoryCommits: async () => {
          await projectSession?.flush();
          await historyController?.drainHistoryCommits();
        },
        highlightRoom: (room) => roomMap.value?.select(room),
        getSession: () => authoringController?.getSession() ?? null,
        adoptSession: adoptHistorySession,
        logAgent,
        closeAgent: closePowerUp,
      });
      link.deps.handleHistoryView = historyView.applyReport;
      roomMap.value =
        mapScope.run(() =>
          useRoomMap({
            state,
            hook,
            getBootedGame: () => lifecycle.getBootedGame(),
            getSession: () => authoringController?.getSession() ?? null,
            pauseEngine,
            resumeEngine,
            pauseWalkthrough: walkthrough.pauseWalkthrough,
            resumeWalkthrough: walkthrough.resumeWalkthrough,
            onWorldEdited: () =>
              loadAuthoringController().then((controller) => controller.persistSessionState()),
            buildRoomFromMap: (room, from, notes, exitName) =>
              loadAuthoringController().then((controller) =>
                controller.buildRoomFromMap(room, from, notes, exitName),
              ),
          }),
        ) ?? null;
    });
    return mapLoading;
  }

  async function transitionProjectMode(
    mode: "create" | "play",
    restart: boolean,
    change: number,
  ): Promise<boolean> {
    const prior = projectMode;
    if (mode === "create") {
      state.checkpointProblem = "";
      state.entryProblem = "";
      state.returnNote = null;
    }
    if (mode === "play" && state.phase === "running") {
      const reply = await link.query("projectPlay", restart ? { restart: true } : {});
      if (change !== projectModeChange) return false;
      if (!reply.ok) {
        state.returnProblem = reply.reason ?? "Your game needs a restart.";
        return false;
      }
      state.returnNote = reply.restartedRoom ?? null;
    }
    if (mode === "play") state.returnProblem = "";
    projectMode = mode;
    holdAgentPause();
    loadTried();
    link.getWorker()?.postMessage({
      type: "observeSentences",
      enabled: mode === "create",
    } satisfies WorkerInbound);
    let game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    function retainGameOwner(owner: ProjectSession | null, epoch: number): boolean {
      const current = lifecycle.getBootedGame();
      if (current === game) return true;
      // A first chat save can fork a catalog game while Create awaits its reply.
      // The same live session advances its own current-game guard only for that fork.
      if (
        !current ||
        !owner ||
        owner !== projectSession ||
        owner.closed ||
        epoch !== projectOpenEpoch ||
        link.getWorker() !== worker
      )
        return false;
      game = current;
      return true;
    }
    function refuseOpening(cause: unknown): false {
      if (
        change === projectModeChange &&
        lifecycle.getBootedGame() === game &&
        link.getWorker() === worker
      ) {
        state.status = String(cause);
        state.entryProblem =
          cause instanceof ResourceCommitError && cause.behindStorage
            ? cause.removed
              ? PROJECT_REMOVED_MESSAGE
              : STALE_SAVE_MESSAGE
            : "Could not open Create. Reload and try again.";
        projectMode = prior;
        holdAgentPause();
      }
      return false;
    }
    if (mode === "create" && game?.installed && !game.authoredGame && game.historyLifetime) {
      const original = game;
      state.status = "Finishing the current conversation before opening Create…";
      const chats = await (await loadAuthoringController()).prepareConversationTransfer();
      if (
        lifecycle.getBootedGame() !== original ||
        link.getWorker() !== worker ||
        change !== projectModeChange ||
        projectMode !== mode
      )
        return false;
      const id = requireProjectId(`edition-${crypto.randomUUID()}`);
      game = {
        ...game,
        projectId: id,
        authoredGame: {
          projectId: id,
          title: game.title,
          authoredAt: new Date().toISOString(),
          files: game.files,
          words: game.words,
          imported: true,
          roomGeneration: false,
          ...(chats ? { chats } : {}),
          library: {
            version: 1,
            revision: game.revision,
            source: "folder",
            profile: roomMap.value?.resources.value.profile?.id ?? "2.936",
            validation: { status: "ready", message: "Ready to edit" },
          },
        },
      };
      lifecycle.setBootedGame(game);
      if (conversationTransition?.game === original && conversationTransition.worker === worker)
        conversationTransition.game = game;
    }
    if (mode !== "create" || !game?.authoredGame || state.phase !== "running") return true;
    const acquisition = conversationProjectOpening;
    if (acquisition?.game === game && acquisition.worker === worker) {
      let openingFailure: unknown;
      const acquired = await acquisition.task.catch((cause: unknown) => {
        openingFailure = cause;
        return null;
      });
      if (
        change !== projectModeChange ||
        projectMode !== mode ||
        !retainGameOwner(acquired, projectOpenEpoch) ||
        link.getWorker() !== worker ||
        state.phase !== "running"
      )
        return false;
      if (openingFailure !== undefined) return refuseOpening(openingFailure);
      if (!acquired || projectSession !== acquired) return false;
    }
    if (projectSessionOpening !== undefined) {
      const openingRun = projectSessionOpening;
      const openingEpoch = projectOpenEpoch;
      await projectSessionOpeningTask;
      if (
        change !== projectModeChange ||
        projectMode !== mode ||
        !retainGameOwner(projectSession, openingEpoch) ||
        link.getWorker() !== worker ||
        projectOpenEpoch !== openingEpoch
      )
        return false;
      if (projectSessionOpeningError !== undefined)
        return refuseOpening(projectSessionOpeningError);
      if (projectSession?.runToken !== openingRun) return false;
    }
    // The worker needs the saved cursor before granting a Play-booted game's
    // first editing lane; opening the main-thread session happens afterwards.
    // A session already open for this game opened from a confirmed record,
    // and its writes are generation-checked: its first commit may still be
    // saving, so storage is not asked again.
    if (
      !game.installed &&
      game.authoredGame.projectHistory === undefined &&
      !(projectSession && !projectSession.closed)
    ) {
      try {
        await adoptStoredProject(game, STALE_SAVE_MESSAGE);
        if (
          change !== projectModeChange ||
          projectMode !== mode ||
          !retainGameOwner(projectSession, projectOpenEpoch) ||
          link.getWorker() !== worker ||
          state.phase !== "running"
        )
          return false;
      } catch (cause) {
        if (
          change === projectModeChange &&
          lifecycle.getBootedGame() === game &&
          link.getWorker() === worker &&
          cause instanceof ResourceCommitError &&
          cause.behindStorage
        ) {
          if (cause.removed) tellRemoved();
          else tellBehindStorage();
        }
        return refuseOpening(cause);
      }
    }
    // A Play conversation can open the admission lane without entering Create.
    // Complete the requested worker transition even when that lane already exists.
    const data = game.authoredGame;
    const owner = projectSession;
    const ownerEpoch = projectOpenEpoch;
    return link
      .query("projectCreate", {
        progressMode: projectMode,
        ...(data.workspace ? { documents: data.workspace } : {}),
        ...(data.projectHistory ? { history: data.projectHistory } : {}),
      })
      .then(async (reply) => {
        if (
          change !== projectModeChange ||
          projectMode !== "create" ||
          !retainGameOwner(owner, ownerEpoch) ||
          !game ||
          link.getWorker() !== worker
        )
          return false;
        if (!reply.grant) {
          projectMode = prior;
          holdAgentPause();
          state.entryProblem = reply.reason ?? "Open this game in Create to edit it.";
          state.status = state.entryProblem;
          return false;
        }
        if (projectSession && projectSession.runToken !== reply.grant.runToken) {
          await projectSession.flush();
          const { loadAuthoredGame } = await import("../project/gameStorage.ts");
          const saved = await loadAuthoredGame(data.projectId);
          if (
            change !== projectModeChange ||
            projectMode !== "create" ||
            lifecycle.getBootedGame() !== game ||
            link.getWorker() !== worker
          )
            return false;
          if (saved === null) throw new Error("The saved project is missing. Reopen the game.");
          game.authoredGame = saved;
        }
        await openSession(reply.grant);
        if (
          change !== projectModeChange ||
          projectMode !== mode ||
          link.getWorker() !== worker ||
          !retainGameOwner(projectSession, projectOpenEpoch)
        )
          return false;
        if (projectSessionOpeningError !== undefined) throw projectSessionOpeningError;
        if (
          !projectSession ||
          projectSession.closed ||
          projectSession.runToken !== reply.grant.runToken
        )
          throw new Error("The project session could not open.");
        return true;
      })
      .catch(refuseOpening);
  }

  function retireConversationTransition(): void {
    const moving = conversationTransition;
    conversationTransition = undefined;
    state.conversationTransitioning = false;
    moving?.retire();
  }

  async function conversationTransitionReady(): Promise<boolean> {
    const moving = conversationTransition;
    if (!moving) return true;
    if (moving.game !== lifecycle.getBootedGame() || moving.worker !== link.getWorker()) {
      retireConversationTransition();
      return true;
    }
    const mode = projectMode;
    const completed = await moving.task;
    return (
      completed &&
      projectMode === mode &&
      link.getWorker() === moving.worker &&
      lifecycle.getBootedGame() === moving.game
    );
  }

  return {
    /** The room the running game is in, from the worker's cycle heartbeat. */
    currentRoom: computed(() => hook.room),
    /** The running game's cycle count from the same heartbeat; it advances while the game runs. */
    currentCycle: computed(() => hook.cycle),
    playerSentences,
    loadPlayerSentences,
    resolvePlayerSentence(entry: PlayerSentence) {
      if (!sentenceTools) return;
      playerSentences.value = sentenceTools.resolvePlayerSentence(playerSentences.value, entry);
      if (triedProject) sentenceTools.savePlayerSentences(triedProject, playerSentences.value);
    },
    async setProjectMode(mode: "create" | "play", restart = false): Promise<boolean> {
      const game = lifecycle.getBootedGame();
      const worker = link.getWorker();
      if (
        mode === "create" &&
        projectMode === mode &&
        conversationTransition?.game === game &&
        conversationTransition.worker === worker
      )
        return conversationTransition.task;
      const change = ++projectModeChange;
      retireConversationTransition();
      if (mode !== "create" || !game?.installed || projectSession)
        return transitionProjectMode(mode, restart, change);
      const retired = Promise.withResolvers<boolean>();
      const moving = {
        game,
        worker,
        task: Promise.race([transitionProjectMode(mode, restart, change), retired.promise]),
        retire: () => retired.resolve(false),
      };
      conversationTransition = moving;
      state.conversationTransitioning = true;
      try {
        return await moving.task;
      } finally {
        if (conversationTransition === moving) {
          conversationTransition = undefined;
          state.conversationTransitioning = false;
        }
      }
    },
    takePlayBack: () => {
      state.checkpointProblem = "";
      return progressOwnership.takeBack();
    },
    async getConversationAgent() {
      const controller = await loadAuthoringController();
      for (;;) {
        if (!(await conversationTransitionReady())) return null;
        const game = lifecycle.getBootedGame();
        const worker = link.getWorker();
        const agent = await controller.getConversationAgent();
        if (conversationTransition) continue;
        if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
        return agent;
      }
    },
    getProjectSession: () => projectSession,
    async setRoomGeneration(
      projectId: ProjectId,
      enabled: boolean,
      expectedGeneration?: number,
    ): Promise<void> {
      const session = projectSession;
      const game = lifecycle.getBootedGame();
      if (session && !session.closed && game?.projectId === projectId) {
        await session.setRoomGeneration(enabled);
        await session.flush();
        return;
      }
      const { setStoredRoomGeneration } = await import("../project/gameStorage.ts");
      await setStoredRoomGeneration(projectId, enabled, expectedGeneration);
    },
    previewImageCels(bytes: Uint8Array | null, loops?: readonly number[]): void {
      if (projectSession)
        link.getWorker()?.postMessage({
          type: "imageEgoPreview",
          runToken: projectSession.runToken,
          bytes,
          ...(loops ? { loops } : {}),
        } satisfies WorkerInbound);
    },
    pendingProjectRestart,
    restartWithChanges() {
      return projectSession?.restartWithChanges();
    },
    reenterRoom() {
      return projectSession?.reenterRoom();
    },
    submitProjectEdit(
      edit: { changes: readonly ProjectChange[] } & Omit<ProjectCommitMetadata, "time">,
    ) {
      const session = projectSession;
      if (session === null) throw new Error("Open this game in Create to edit it.");
      if (edit.author === "creator") return session.stage(edit.changes);
      const proposal = session.model.propose(session.model.capture(), edit.label, edit.changes);
      return session.submit({
        proposal,
        origin: edit.origin,
        label: edit.label,
        author: edit.author,
      });
    },
    stopRoomGeneration: () => authoringController?.stopRoomGeneration(),
    retryRoomGeneration: () => authoringController?.retryRoomGeneration(),
    stopAgent: () => authoringController?.stopAgent(),
    continueAgent: (requestLimit?: number) => authoringController?.continueAgent(requestLimit),
    discardAgent: () => authoringController?.discardAgent(),
    state,
    get audio() {
      return audio!;
    },
    toggleMute,
    setAudioMode,
    resumeAudio,
    discoverGames,
    bootGame: lifecycle.bootGame,
    bootAgentGame: lifecycle.bootAgentGame,
    bootAuthoredGame: lifecycle.bootAuthoredGame,
    openStarterRecovery: lifecycle.openStarterRecovery,
    startWalkthrough: walkthrough.startWalkthrough,
    stopWalkthrough: walkthrough.stopWalkthrough,
    setWalkthroughSpeed: walkthrough.setWalkthroughSpeed,
    toggleWalkthroughPause: walkthrough.toggleWalkthroughPause,
    toggleWalkthroughPauseOnDialog: walkthrough.toggleWalkthroughPauseOnDialog,
    advanceDialog: walkthrough.advanceDialog,
    pauseWalkthrough: walkthrough.pauseWalkthrough,
    resumeWalkthrough: walkthrough.resumeWalkthrough,
    seekToTick: walkthrough.seekToTick,
    seekToCheckpoint: walkthrough.seekToCheckpoint,
    // The player's own input: the first key, click or command after a
    // Start over starts the note's countdown.
    sendInput: (text: string) => {
      startOverNote.noteInput();
      sendInput(text);
    },
    sendEdit: (text: string) => {
      startOverNote.noteInput();
      sendEdit(text);
    },
    sendDirection: (dir: number, sessionId?: number) => {
      startOverNote.noteInput();
      sendDirection(dir, sessionId);
    },
    sendKey: (code: number, sessionId?: number, pointer?: boolean) => {
      startOverNote.noteInput();
      sendKey(code, sessionId, pointer);
    },
    sendJoystick,
    sendClick: (x: number, y: number, sessionId?: number) => {
      startOverNote.noteInput();
      sendClick(x, y, sessionId);
    },
    sendMenu: (op: MenuOp, x: number, y: number, sticky?: boolean) => {
      startOverNote.noteInput();
      sendMenu(op, x, y, sticky);
    },
    dismissModal,
    submitPrompt,
    ejectGame: lifecycle.ejectGame,
    clearAgentLog,
    logAgent,
    releaseAgentAudioPreviews,
    pauseEngine,
    resumeEngine,
    /**
     * Preview surfaces' owned freeze: pauses under a unique token, awaits the
     * same worker's FIFO state reply, and releases only that hold while the
     * captured worker is still current. Resolves a no-op lease with no run.
     */
    acquireRuntimePauseLease,
    get roomMap() {
      return roomMap.value!;
    },
    get historyView() {
      return historyView!;
    },
    /**
     * The transport bar's model — the walkthrough artifact's while one plays,
     * else the live recording's: always on from boot, LIVE-pinned, recording
     * and saving on its own.
     */
    get transport(): TransportModel | null {
      if (state.phase !== "running") return null;
      if (state.walkthrough.active) return walkthrough.transport;
      return historyView!.transport;
    },
    /** The "history not saved" banner's Try now: resend, then Saved or the reason. */
    retryHistorySave: async () => historyController?.retrySave(),
    /** Beside a stored tape this version cannot extend, start a new one (player-confirmed). */
    startNewTimeline: async () => historyController?.startNewTimeline(),
    /** That old tape's stored records, verbatim as JSON, for its own reader. */
    readOldTimeline: async () => (await historyController?.readOldTimeline()) ?? null,
    /** Export waits out in-flight history commits before reading the tape. */
    drainHistoryCommits: async () => {
      await historyController?.drainHistoryCommits();
    },
    observeMapFrame: (frame: Frame) => roomMap.value?.observeFrame(frame),
    readFrames: async (req: Parameters<ReturnType<typeof useEngineDebug>["readFrames"]>[0]) =>
      (await loadEngineDebug()).readFrames(req),
    getAuthoringSession: () => authoringController?.getSession() ?? null,
    getAgentRuntime: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["getAgentRuntime"]>
    ) => (await loadAuthoringController()).getAgentRuntime(...args),
    updateAiConfig,
    openPowerUp(config: LlmConfig) {
      if (projectMode !== "create") return openPowerUp(config);
      closePowerUp();
      state.powerUp.open = true;
      state.powerUp.mode = "remix";
      return Promise.resolve();
    },
    closePowerUp,
    submitPowerUp,
    retryAskSave: async () => (await loadAuthoringController()).retryAskSave(),
    listReferences: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["listReferences"]>
    ) => (await loadAuthoringController()).listReferences(...args),
    attachRoomReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachRoomReference"]>
    ) => (await loadAuthoringController()).attachRoomReference(...args),
    attachCharacterReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachCharacterReference"]>
    ) => (await loadAuthoringController()).attachCharacterReference(...args),
    attachStudioReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachStudioReference"]>
    ) => (await loadAuthoringController()).attachStudioReference(...args),
    detachReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["detachReference"]>
    ) => (await loadAuthoringController()).detachReference(...args),
    commitStagedView: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["commitStagedView"]>
    ) => (await loadAuthoringController()).commitStagedView(...args),
    commitPictureEdit: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["commitPictureEdit"]>
    ) => (await loadAuthoringController()).commitPictureEdit(...args),
    commitRoomEdit: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["commitRoomEdit"]>
    ) => (await loadAuthoringController()).commitRoomEdit(...args),
    commitViewEdit: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["commitViewEdit"]>
    ) => (await loadAuthoringController()).commitViewEdit(...args),
    isInstalledGame: lifecycle.isInstalledGame,
    currentGame: lifecycle.currentGame,
    getBootedGame: lifecycle.getBootedGame,
    exportCurrentGame: lifecycle.exportCurrentGame,
    exportOriginalSavFile: (description?: string) =>
      link.query("exportSav", description === undefined ? {} : { description }, 10_000),
    importOriginalSavFile: async (
      bytes: Uint8Array,
    ): Promise<{
      ok: boolean;
      room?: number;
      error?: string;
      storageWarning?: string;
    }> => {
      const reply = await link.query("importSav", { bytes }, 10_000);
      if (!reply.ok) {
        return {
          ok: false,
          ...(reply.error ? { error: reply.error } : {}),
        };
      }
      const flush = await autosaveController.flushAutosaveDetailed(3_000);
      const durable = flush.status === "saved";
      return {
        ok: true,
        ...(reply.room !== undefined ? { room: reply.room } : {}),
        ...(!durable
          ? {
              storageWarning:
                "The save loaded in this tab, but browser storage could not save it. Save inside the game or export a backup before leaving.",
            }
          : {}),
      };
    },
    recoverHistory: () => link.query("historyRecover"),
    startTestRecording,
    stopTestRecording,
    cancelTestRecording,
    saveRecordedTest,
    runTests,
    resumeLastGame: autosaveController.resumeLastGame,
    resumeFromRecord: autosaveController.resumeFromRecord,
    /**
     * Earlier progress "Open checkpoint": a proven, rebound checkpoint into
     * its explicitly selected destination — revalidated against the live
     * body and settled only by the worker's real restore acknowledgement.
     */
    resumeEarlierCheckpoint: autosaveController.resumeEarlierCheckpoint,
    /** The pending resume's proven destination while it awaits the ack. */
    pendingProgressTarget: autosaveController.pendingProgressTarget,
    startOver,
    undoStartOver,
    dismissStartOverNote: startOverNote.hide,
    /** Boot the running project again from storage under its own AI settings. */
    reloadFromStorage: () => autosaveController.reloadFromStorage(activeLlmConfig),
    flushAutosave: async (timeoutMs?: number) => {
      const documents = projectSession?.flush().catch((cause: unknown) => {
        logAgent("error", `Could not save project documents: ${String(cause)}`);
      });
      const [progress] = await Promise.all([
        autosaveController.flushAutosave(timeoutMs),
        documents,
      ]);
      return progress;
    },
    flushAutosaveDetailed: autosaveController.flushAutosaveDetailed,
    lastAutosaveRecord: autosaveController.lastAutosaveRecord,
    loadExecutionDebug,
    get executionDebug() {
      return executionDebug!;
    },
    setDebugConsumer: async (
      ...args: Parameters<ReturnType<typeof useEngineDebug>["setDebugConsumer"]>
    ) => (await loadEngineDebug()).setDebugConsumer(...args),
    debugWrite: async (...args: Parameters<ReturnType<typeof useEngineDebug>["debugWrite"]>) =>
      (await loadEngineDebug()).debugWrite(...args),
    playHere,
    visitRoom,
    launchRoom,
    /** The live screen objects (ego first when animated): PICTURE editor's walkable estimate. */
    readObjects: () => link.query("objects"),
    debugEventsSince: async (
      ...args: Parameters<ReturnType<typeof useEngineDebug>["debugEventsSince"]>
    ) => (await loadEngineDebug()).debugEventsSince(...args),
    debugTraceSince: async (
      ...args: Parameters<ReturnType<typeof useEngineDebug>["debugTraceSince"]>
    ) => (await loadEngineDebug()).debugTraceSince(...args),
    readEngineState: async (
      ...args: Parameters<ReturnType<typeof useEngineDebug>["readEngineState"]>
    ) => (await loadEngineDebug()).readEngineState(...args),
    shutdownEngine: lifecycle.shutdownEngine,
  };
}
