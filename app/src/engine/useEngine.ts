import type { PcDisplay } from "../../../src/runtime/display.ts";
import { requireProjectId } from "../../../src/gameIdentity.ts";
import type { createExecutionDebugLink } from "./executionDebugLink.ts";
import type { PlayerSentence } from "../project/playerSentences.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import { openContainer } from "../../../src/container/container.ts";
import { diffProjectDocuments, type ProjectChange } from "../../../src/authoring/projectContent.ts";
import { readProjectWorkspace } from "../../../src/authoring/projectWorkspace.ts";
import type { ProjectCommitMetadata } from "../../../src/authoring/projectHistoryData.ts";
import type { ProjectSession, PendingProjectRestart } from "../project/projectSession.ts";
import type { HistoryBoot } from "../../../src/agent/history.ts";
import { base64ToBytes } from "../project/bytes.ts";
import { detectProfile, type ProfileId } from "../../../src/runtime/profile.ts";
import type { AgentHandler, LlmRequest } from "../agent/hostRequests.ts";
import {
  computed,
  effectScope,
  getCurrentScope,
  markRaw,
  onScopeDispose,
  reactive,
  ref,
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
import type {
  RoomAuthoringRequest,
  RoomProjectOwner,
  useAuthoringController,
} from "../authoring/useAuthoringController.ts";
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
import {
  clearCachedGame,
  loadAuthoredGame,
  setStoredRoomGeneration,
} from "../project/gameStorage.ts";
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
import { createProjectOwner, PROJECT_GIVEN_UP, ProjectKeptError } from "../project/projectOwner.ts";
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
import { createLazySingleton } from "./lazySingleton.ts";
import {
  activeProjectSession,
  createSessionModeState,
  isConversationTransitionSatisfied,
  isModeEpochCurrent,
  isSessionEpochCurrent,
  liveProjectSession,
  matchConversationProjectOpening,
  matchConversationTransition,
  mountedProjectSession,
  sessionRunScope,
  stepSessionMode,
  type ProjectMode,
  type SessionModeState,
  type SessionModeStep,
} from "./sessionModeMachine.ts";
import type { useEngineDebug } from "./useEngineDebug.ts";
import type { useRoomMap } from "../world/useRoomMap.ts";
import type {
  GameStop,
  WorkerInbound,
  WorkerQueryPayload,
  WorkerControl,
} from "../worker/workerProtocol.ts";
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
    retryWorkspace?: () => Promise<void> | undefined;
    discardWorkspace?: () => Promise<void> | undefined;
    /** A new engine replaced the game, or the game was left: drop its picture. */
    onScreenReset?: () => void;
    onAppearance?: (
      id: string | null,
      files?: ReadonlyMap<string, Uint8Array>,
      pcDisplay?: PcDisplay,
    ) => void;
  },
) {
  let sessionMode: SessionModeState<ProjectSession, BootedGame, Worker> = createSessionModeState();
  const SAVED_PROJECT = { state: "saved", message: "", pending: false } as const;
  const projectSave = shallowRef<{
    readonly state: "saved" | "pending" | "saving" | "failed" | "conflict";
    readonly message: string;
    readonly pending: boolean;
  }>(SAVED_PROJECT);
  const workspacePending = ref(false);
  const pendingProjectRestart = shallowRef<PendingProjectRestart | null>(null);
  /** The LOGIC whose pass never returns, so the game stands still; null while it plays. */
  const repeatingLogic = shallowRef<number | null>(null);
  /** Why the game stands still: a room without LOGIC or an error; null while it plays. */
  const gameStop = shallowRef<GameStop | null>(null);
  let audio: AgiAudio | null = null;
  let detachAudioGesture: (() => void) | null = null;
  let engineDisposed = false;
  const amigaSettings = useAmigaRegion();
  const pcDisplaySettings = usePcDisplay();

  const state = reactive<EngineState>({
    agentTask: null,
    genesisShowreel: null,
    roomGeneration: null,
    loading: null,
    leaving: false,
    controls: [],
    inputEnabled: false,
    inputReady: false,
    holdToMove: false,
    menuAvailable: false,
    pcClickWalkReady: false,
    pcModalClickToken: null,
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
    takeBack: "",
    returnProblem: "",
    returnRoom: null,
    returnNote: null,
    entryProblem: "",
    conversationTransitioning: false,
    staleTab: false,
    projectRemoved: "",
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

  const CONVERSATION_TRANSFER_STATUS = "Finishing the current conversation before opening Create…";

  function syncProjectSave(): void {
    const active = activeProjectSession(sessionMode);
    if (!active) {
      projectSave.value = SAVED_PROJECT;
      return;
    }
    const status = active.saveStatus();
    projectSave.value = {
      state: status.state,
      message: status.message,
      pending: active.pendingChanges,
    };
  }

  function applySessionMode(step: SessionModeStep<ProjectSession, BootedGame, Worker>): void {
    sessionMode = step.state;
    state.conversationTransitioning = sessionMode.conversationTransition !== undefined;
    let firstError: unknown;
    let hasError = false;
    for (const effect of step.effects) {
      try {
        if (effect.type === "disposeSession") {
          effect.session.dispose();
        } else {
          if (state.status === CONVERSATION_TRANSFER_STATUS) state.status = "";
          effect.transition.retire();
        }
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    syncProjectSave();
    if (hasError) throw firstError;
  }

  let activeWalkthroughSession = 0;
  let walkthroughAbort: () => void = () => {};
  let activeLlmConfig: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };
  const urlReplaySeedText =
    import.meta.env?.MODE === "test"
      ? new URLSearchParams(location.search).get("replaySeed")
      : null;
  const urlReplaySeed = urlReplaySeedText === null ? null : Number(urlReplaySeedText);
  let activeReplaySeed: number | null =
    urlReplaySeed !== null && Number.isInteger(urlReplaySeed) ? urlReplaySeed : null;
  let activeReplayRngVersion: 1 | 2 = 1;
  const observationListeners = new Set<(obs: ReplayObservation) => void>();

  const pendingLog: Parameters<ReturnType<typeof createAgentLogger>["logAgent"]>[] = [];
  // Mirrored from agentLog.ts's retention bound while its serializer stays lazy.
  const PENDING_LOG_MAX_ENTRIES = 500;
  let pendingLogDropped = 0;
  let pendingNextSeq = 0;
  const loggerLoader = createLazySingleton(async () => {
    const { createAgentLogger } = await import("../agent/agentLog.ts");
    return createAgentLogger(state, {
      initialOmittedEntries: pendingLogDropped,
      initialSeq: pendingNextSeq,
    });
  });
  function drainPendingLog(instance: ReturnType<typeof createAgentLogger>): void {
    while (pendingLog.length > 0) {
      const queued = pendingLog.shift()!;
      try {
        instance.logAgent(...queued);
      } catch {
        // A malformed queued payload must not drop later entries or discard the logger.
      }
    }
  }
  function prepareAgentLog(): Promise<void> {
    return loggerLoader.load().then((instance) => {
      drainPendingLog(instance);
    });
  }
  const logAgent: ReturnType<typeof createAgentLogger>["logAgent"] = (...entry) => {
    const loaded = loggerLoader.peek();
    if (loaded) {
      drainPendingLog(loaded);
      return loaded.logAgent(...entry);
    }
    // Plain play-side log lines stay visible in state.agentLog without pulling
    // agentLog.ts's serializer or audio preview code into Play's startup path.
    if (entry[0] === "log" && entry[2] === undefined && pendingLog.length === 0) {
      pendingNextSeq++;
      state.agentLog.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        seq: pendingNextSeq,
        timestamp: Date.now(),
        kind: "log",
        detail: entry[1],
      });
      while (state.agentLog.length > PENDING_LOG_MAX_ENTRIES) {
        state.agentLog.shift();
        pendingLogDropped++;
        state.omittedLogEntries = pendingLogDropped;
      }
      return;
    }
    pendingLog.push(entry);
    // The deferred queue keeps the logger's entry bound before it loads.
    if (pendingLog.length > PENDING_LOG_MAX_ENTRIES) {
      pendingLog.shift();
      pendingLogDropped++;
    }
    void prepareAgentLog().catch(() => {});
  };
  function clearAgentLog(): void {
    pendingLog.length = 0;
    pendingLogDropped = 0;
    pendingNextSeq = 0;
    const loaded = loggerLoader.peek();
    if (loaded) {
      loaded.clearAgentLog();
    } else {
      state.agentLog = [];
      state.omittedLogEntries = 0;
      if (state.powerUp) {
        state.powerUp.feedStart = 0;
        state.powerUp.feedStartSeq = 1;
      }
    }
  }
  function releaseAgentAudioPreviews(): void {
    loggerLoader.peek()?.releaseAgentAudioPreviews();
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
    post: (paused, owner) =>
      link.getWorker()?.postMessage({
        type: "pause",
        paused,
        ...(owner === "powerUp" && { agent: true }),
      } satisfies WorkerInbound),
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
  let openedProject: ProjectId | undefined;
  /** The project this tab closed, or never got to open, because another tab opened it. */
  let openElsewhere: ProjectId | undefined;
  const projectOwner = createProjectOwner(async (projectId) => {
    if (lifecycle.getBootedGame()?.projectId === projectId) {
      // The other tab goes on from here. A game that does not answer must not hold it up.
      await autosaveController.flushAutosave();
      if (authoringLoader.peek()?.unsavedRoom()) return "kept";
      const opening = currentSessionState();
      if (opening.phase === "opening") await opening.task;
      if (lifecycle.getBootedGame()?.projectId !== projectId) return;
      // A field stores what was typed as it loses focus.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const session = activeProjectSession(sessionMode);
      if (session && !(await session.handOver(flushProject))) return "kept";
      syncProjectSave();
      if (lifecycle.getBootedGame()?.projectId !== projectId) return;
      // The session has closed. A cleanup error must not keep the lock on a closed game.
      try {
        roomMap.value?.handOver();
        progressOwnership.giveUp();
        authoringLoader.peek()?.resetSession();
      } catch (error) {
        console.error("Game cleanup after handover failed:", error);
      }
    }
    openElsewhere = projectId;
  });
  /** The first change of a built-in game made a copy, which this tab has open from then on. */
  function copyOpened(projectId: ProjectId): void {
    openedProject = projectId;
    void projectOwner.take(projectId);
  }
  const gaveProjectUp = () =>
    openElsewhere !== undefined && lifecycle.getBootedGame()?.projectId === openElsewhere;
  function warnBeforeUnload(event: BeforeUnloadEvent): void {
    event.preventDefault();
    event.returnValue = "";
  }
  const unsavedProject = computed(() => workspacePending.value || projectSave.value.pending);
  const observeOwner = (event: StorageEvent) => progressOwnership.observe(event.key);
  window.addEventListener("storage", observeOwner);
  if (getCurrentScope()) {
    watch(
      unsavedProject,
      (unsaved) => {
        if (typeof window === "undefined") return;
        if (unsaved) window.addEventListener("beforeunload", warnBeforeUnload);
        else window.removeEventListener("beforeunload", warnBeforeUnload);
      },
      { immediate: true, flush: "sync" },
    );
    onScopeDispose(() => {
      engineDisposed = true;
      audioLoader.reset();
      runPreparationLoader.reset();
      detachAudioGesture?.();
      detachAudioGesture = null;
      if (audio !== null) {
        void audio.close();
        audio = null;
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
      window.removeEventListener("beforeunload", warnBeforeUnload);
      progressOwnership.close();
    });
  }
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
  const { sendInput, sendDirection, sendKey, sendClick, sendMenu, sendJoystick } = input;
  const startOverNote = useStartOverNote(state);

  const executionDebugLoader = createLazySingleton(async () => {
    const { createExecutionDebugLink } = await import("./executionDebugLink.ts");
    const instance = createExecutionDebugLink(link.query);
    link.deps.handleDebugEvent = instance.handle;
    return instance;
  });
  function loadExecutionDebug(): Promise<ReturnType<typeof createExecutionDebugLink>> {
    return executionDebugLoader.load();
  }
  const engineDebugLoader = createLazySingleton(async () => {
    const { useEngineDebug } = await import("./useEngineDebug.ts");
    return useEngineDebug({ state, link });
  });
  function loadEngineDebug(): Promise<ReturnType<typeof useEngineDebug>> {
    return engineDebugLoader.load();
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
    window.__AGI_STATE__ = state;
    window.__AGI_FRAME__ = link.getLatestFrame;
    window.__AGI_PROJECT__ = {
      getSession: () => mountedProjectSession(sessionMode),
      getWorker: link.getWorker,
      query: link.query,
    };
    if (getCurrentScope())
      onScopeDispose(() => {
        // A replacement may already have published its own inspection hooks.
        if (window.__AGI_STATE__ !== state) return;
        delete window.__AGI_STATE__;
        delete window.__AGI_PROJECT__;
        delete window.__AGI_FRAME__;
        delete window.__AGI_REPLAY__;
        delete window.__AGI_AUDIO__;
        delete window.__AGI_TRACE__;
      });
    if (typeof window !== "undefined") {
      try {
        Object.defineProperty(window, "__AGI_TRACE__", {
          get: () =>
            state.agentLog.map((entry) => {
              const copy = { ...entry };
              delete copy.audio;
              return copy;
            }),
          set: (val: unknown) => {
            if (Array.isArray(val) && val.length === 0) clearAgentLog();
          },
          configurable: true,
          enumerable: true,
        });
      } catch {
        // createAgentLogger replaces this getter once loaded.
      }
    }
  }

  /**
   * Storage moved past the running game, found by a refused autosave or
   * another tab's notice: the Agent says so and offers Reload game, as a
   * refused turn does, and the stage's note says it while it is closed.
   */
  function tellBehindStorage(): void {
    // The tab that has the game now changed it. This one has no edits left, only Take back.
    if (gaveProjectUp()) return;
    state.checkpointProblem = "";
    activeProjectSession(sessionMode)?.stopWrites();
    syncProjectSave();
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
    const message = (state.projectRemoved ||= PROJECT_REMOVED_MESSAGE);
    state.checkpointProblem = "";
    activeProjectSession(sessionMode)?.stopWrites("removed");
    syncProjectSave();
    autosaveController.handleRecoveryError(message);
    logAgent("error", message);
    state.powerUp.error = message;
    state.powerUp.offerReload = false;
    state.staleTab = false;
    historyController?.forgetRemovedGame();
  }

  async function flushProject(includePartDrafts = true): Promise<void> {
    if (gaveProjectUp() || activeProjectSession(sessionMode)?.saveStatus().state === "conflict")
      return;
    if (includePartDrafts) await engineOptions?.flushWorkspace?.();
    const session = activeProjectSession(sessionMode);
    // A session that another tab took over saved everything before it closed.
    if (session === null || session.closed) return;
    await session.flush();
    if (session.saveStatus().state !== "saved") throw new Error(session.saveStatus().message);
  }
  async function retryProjectSave(): Promise<void> {
    const workspace = engineOptions?.retryWorkspace?.();
    if (workspace) {
      await workspace;
      return;
    }
    await flushProject(false);
  }
  async function discardProject(): Promise<void> {
    const workspace = engineOptions?.discardWorkspace?.();
    if (workspace) {
      await workspace;
      syncProjectSave();
      return;
    }
    const session = activeProjectSession(sessionMode);
    if (!session || session.saveStatus().state === "conflict") return;
    session.discard();
    projectSave.value = SAVED_PROJECT;
  }

  const autosaveController = useAutosaveController({
    state,
    // The worker grants the run before the editor modules finish loading.
    // Checkpoints keep that owner while its project session opens.
    getRunScope: () => sessionRunScope(sessionMode),
    getWriterGeneration: () => progressOwnership.generation(),
    getBootedGame: () => lifecycle.getBootedGame(),
    getWorker: link.getWorker,
    async prepareCheckpoint(game, files, checkpointRevision) {
      const session = activeProjectSession(sessionMode);
      if (session === null) return "legacy";
      if ((await session.prepareCheckpoint(checkpointRevision)) === "not_ready") return "not_ready";
      const revision = session.model.capture().lastAdmissibleBuild!.identity.revision;
      if (checkpointRevision !== undefined && checkpointRevision !== revision) return "refused";
      if (files !== undefined && computeResourceRevision(files) !== revision) return "refused";
      return session === activeProjectSession(sessionMode) &&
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
    takeProject: projectOwner.take,
    configForGame: (projectId, config) => lifecycle.configForGame(projectId, config),
    // A refused or unanswered restore retires the armed worker through the
    // lifecycle's own seam: terminate, drain, error surface — the slot's
    // checkpoint and pointer stay exactly as they were.
    retireFailedRecovery: (game, message) => lifecycle.retireFailedRecovery(game, message),
  });

  link.deps.projectClosed = (preservePlayOwnership) => {
    playRoom = undefined;
    applySessionMode(stepSessionMode(sessionMode, { type: "closeProject" }));
    if (!preservePlayOwnership) progressOwnership.close();
    projectOwner.keepOnly(preservePlayOwnership ? openedProject : undefined);
    executionDebugLoader.peek()?.reset();
    pendingProjectRestart.value = null;
    repeatingLogic.value = null;
    gameStop.value = null;
  };
  link.deps.repeatingLogic = (logic) => {
    repeatingLogic.value = logic;
  };
  link.deps.gameStopped = (stop) => {
    gameStop.value = stop;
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
  type OpenSessionResult =
    | { readonly status: "open"; readonly session: ProjectSession }
    | { readonly status: "failed"; readonly error: unknown }
    | { readonly status: "stale" }
    | { readonly status: "noop" };
  type ProjectAdmissionGrant = NonNullable<
    Extract<WorkerControl, { type: "booted" }>["projectAdmission"]
  >;

  const currentSessionState = () => sessionMode.session;
  let refusedCreateEpoch: number | undefined;
  let loadingSession: { readonly epoch: number; readonly grant: ProjectAdmissionGrant } | undefined;
  let playRoom:
    | {
        readonly game: BootedGame;
        readonly worker: Worker | null;
        pending: Promise<void> | null;
        grant?: ProjectAdmissionGrant;
        confirmedRevision?: string;
      }
    | undefined;
  /** A World map room in the making. A project that opens waits for it, as for a walked room. */
  let mapBuild: Promise<void> | undefined;

  function playRoomFor(game: BootedGame, worker: Worker | null) {
    return playRoom?.game === game && playRoom.worker === worker ? playRoom : undefined;
  }

  async function openSession(grant: ProjectAdmissionGrant | undefined): Promise<OpenSessionResult> {
    if (engineDisposed) return { status: "stale" };
    const openedGame = lifecycle.getBootedGame();
    const worker = link.getWorker();
    if (grant === undefined) return { status: "noop" };
    const initial = currentSessionState();
    if (initial.phase === "opening" && initial.runToken === grant.runToken) {
      const { epoch, task } = initial;
      await task;
      const settled = currentSessionState();
      if (engineDisposed || settled.epoch !== epoch) return { status: "stale" };
      if (settled.phase === "failed") return { status: "failed", error: settled.error };
      if (
        settled.phase === "open" &&
        settled.session.runToken === grant.runToken &&
        !settled.session.closed
      )
        return { status: "open", session: settled.session };
      return { status: "stale" };
    }
    if (
      initial.phase === "open" &&
      initial.session.runToken === grant.runToken &&
      !initial.session.closed
    ) {
      const { epoch, session } = initial;
      await session.ready;
      const settled = currentSessionState();
      if (engineDisposed || settled.epoch !== epoch) return { status: "stale" };
      if (settled.phase === "failed") return { status: "failed", error: settled.error };
      if (
        settled.phase === "open" &&
        settled.session === session &&
        settled.session.runToken === grant.runToken &&
        !settled.session.closed
      )
        return { status: "open", session };
      return { status: "stale" };
    }
    if (
      openedGame?.authoredGame === undefined ||
      openedGame.projectId === undefined ||
      openedGame.historyLifetime == null
    ) {
      if (sessionMode.session.phase !== "idle")
        applySessionMode(stepSessionMode(sessionMode, { type: "resetSession" }));
      return { status: "noop" };
    }
    if (gaveProjectUp()) {
      progressOwnership.giveUp();
      return { status: "noop" };
    }
    let game: BootedGame = openedGame;
    const settled = Promise.withResolvers<void>();
    applySessionMode(
      stepSessionMode(sessionMode, {
        type: "beginSessionOpen",
        runToken: grant.runToken,
        task: settled.promise,
      }),
    );
    const epoch = sessionMode.session.epoch;
    loadingSession = { epoch, grant };
    const current = () =>
      !engineDisposed &&
      isSessionEpochCurrent(sessionMode, epoch) &&
      lifecycle.getBootedGame() === game &&
      link.getWorker() === worker &&
      !game.removed &&
      !game.behindStorage;
    let unmounted: ProjectSession | undefined;
    let disposeAdmission: (() => void) | undefined;
    try {
      const [{ openProjectSession }, { createMainProjectAdmission }] = await Promise.all([
        import("../project/projectSession.ts"),
        import("./mainProjectAdmission.ts"),
      ]);
      // Play can generate while the modules load. Claim storage before waiting
      // so subsequent room requests join this opening.
      if (loadingSession?.epoch === epoch) loadingSession = undefined;
      const room = playRoomFor(game, worker);
      if (room?.pending) await room.pending;
      await mapBuild;
      if (!current()) {
        applySessionMode(stepSessionMode(sessionMode, { type: "abortSessionOpen", epoch }));
        return { status: "stale" };
      }
      // Take the confirmed stored body, including its files, source claims
      // and generation. An existing session checks each write's generation
      // and may still be saving its latest publication.
      const existing = activeProjectSession(sessionMode);
      if (!game.installed && !(existing && !existing.closed)) {
        await adoptStoredProject(game, STALE_SAVE_MESSAGE);
        if (!current()) {
          applySessionMode(stepSessionMode(sessionMode, { type: "abortSessionOpen", epoch }));
          return { status: "stale" };
        }
      }
      const earlyRoom =
        room?.grant?.runToken === grant.runToken && room.confirmedRevision !== undefined
          ? { grant: room.grant, revision: room.confirmedRevision }
          : undefined;
      const admission = createMainProjectAdmission({
        ...(earlyRoom?.grant ?? grant),
        query: link.query,
        current,
        waitForContinue: () => executionDebugLoader.peek()?.waitForContinue(),
        acceptedImage: () => activeProjectSession(sessionMode)?.model.capture().lastAdmissibleBuild,
      });
      disposeAdmission = admission.dispose;
      // Release any previous session once under sessionModeMachine ownership before
      // constructing the replacement so projectSessionCore's owner map never disposes it again.
      applySessionMode(stepSessionMode(sessionMode, { type: "releasePreviousSession", epoch }));
      if (!current()) {
        applySessionMode(stepSessionMode(sessionMode, { type: "abortSessionOpen", epoch }));
        return { status: "stale" };
      }
      const opened = openProjectSession({
        data: game.authoredGame!,
        lifetime: game.historyLifetime!,
        ...(game.installed && game.progressTarget
          ? { forkParent: game.progressTarget.identity }
          : {}),
        admission,
        current,
        // An edit that waits for Continue waits here, so that Undo and Update can still run.
        async boundary() {
          await executionDebugLoader.peek()?.waitForContinue();
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        },
        ...createProjectPublication({
          getGame: () => game,
          setGame(next) {
            game = next;
            lifecycle.setBootedGame(game);
            if (!game.installed && game.projectId) copyOpened(game.projectId);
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
            const active = activeProjectSession(sessionMode);
            state.status = active?.saveStatus().message ?? "";
            pendingProjectRestart.value = active?.pendingRestart ?? null;
          }
          syncProjectSave();
        },
      });
      unmounted = opened;
      if (earlyRoom) {
        // The native answer was saved and confirmed against this run. Publish
        // its exact stored build to the worker before handing it to the editor.
        const snapshot = opened.model.capture();
        const image = snapshot.lastAdmissibleBuild;
        if (
          image?.identity.revision !== earlyRoom.revision ||
          image.identity.revision !== game.revision
        )
          throw new Error("The saved room does not match the running game. Reload and try again.");
        const outcome = await admission.admitPreparedRoom(
          image,
          snapshot.keys.map((key) => ({ key, version: snapshot.version(key) })),
        );
        if (outcome.status !== "committed" && outcome.status !== "unchanged")
          throw new Error(outcome.reason ?? "Could not open the saved room. Reload and try again.");
      }
      if (!current()) {
        applySessionMode(stepSessionMode(sessionMode, { type: "abortSessionOpen", epoch }));
        return { status: "stale" };
      }
      if (playRoom === room) playRoom = undefined;
      unmounted = undefined;
      disposeAdmission = undefined;
      applySessionMode(
        stepSessionMode(sessionMode, { type: "resolveSessionOpen", epoch, session: opened }),
      );
      if (!isSessionEpochCurrent(sessionMode, epoch) || sessionMode.session.phase !== "open")
        return { status: "stale" };
      state.patchTick++;
      if ((await opened.ready) && current()) void autosaveController.flushAutosave();
      const afterReady = currentSessionState();
      if (
        engineDisposed ||
        afterReady.epoch !== epoch ||
        afterReady.phase !== "open" ||
        afterReady.session !== opened ||
        opened.closed
      )
        return { status: "stale" };
      return { status: "open", session: opened };
    } catch (error: unknown) {
      if (
        engineDisposed ||
        !isSessionEpochCurrent(sessionMode, epoch) ||
        lifecycle.getBootedGame() !== game ||
        link.getWorker() !== worker
      ) {
        applySessionMode(stepSessionMode(sessionMode, { type: "abortSessionOpen", epoch }));
        return { status: "stale" };
      }
      applySessionMode(stepSessionMode(sessionMode, { type: "failSessionOpen", epoch, error }));
      if (error instanceof ResourceCommitError && error.behindStorage) {
        if (error.removed) tellRemoved();
        else tellBehindStorage();
      } else state.status = String(error instanceof Error ? error.message : error);
      return { status: "failed", error };
    } finally {
      if (loadingSession?.epoch === epoch) loadingSession = undefined;
      disposeAdmission?.();
      unmounted?.dispose();
      settled.resolve();
    }
  }

  async function roomProjectOwner(
    signal: AbortSignal | undefined,
  ): Promise<(RoomProjectOwner & { readonly ready?: Promise<void>; finish?(): void }) | null> {
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    const initial = currentSessionState();
    const acquisition = matchConversationProjectOpening(sessionMode, game, worker);
    let transition = matchConversationTransition(sessionMode, "create", game, worker);
    const live = liveProjectSession(sessionMode);
    const modeEpoch = sessionMode.modeEpoch;
    const nextEpoch = sessionMode.nextSessionEpoch;
    const sameGame = () =>
      !engineDisposed && lifecycle.getBootedGame() === game && link.getWorker() === worker;
    if (
      game?.authoredGame &&
      !game.installed &&
      initial.phase === "idle" &&
      !acquisition &&
      transition
    ) {
      // Wait before registering a standalone room. Create itself waits for
      // registered rooms to finish before it can open an editing session.
      const opened = await transition;
      if (
        signal?.aborted ||
        !sameGame() ||
        !isModeEpochCurrent(sessionMode, modeEpoch, opened ? "create" : "play")
      )
        return null;
      if (!opened) {
        if (
          refusedCreateEpoch !== modeEpoch ||
          currentSessionState() !== initial ||
          matchConversationProjectOpening(sessionMode, game, worker)
        )
          return null;
        transition = undefined;
      }
    }
    if (
      game &&
      sessionMode.mode === "play" &&
      ((initial.phase === "idle" && !acquisition && !transition) ||
        (initial.phase === "opening" &&
          initial.epoch === loadingSession?.epoch &&
          !initial.previousSession))
    ) {
      const room: NonNullable<typeof playRoom> = playRoomFor(game, worker) ?? {
        game,
        worker,
        pending: null,
      };
      if (initial.phase === "opening" && loadingSession) room.grant ??= loadingSession.grant;
      playRoom = room;
      const previous = room.pending;
      const done = Promise.withResolvers<void>();
      const pending = Promise.all([previous, done.promise]).then(() => {
        if (room.pending === pending) room.pending = null;
      });
      room.pending = pending;
      let confirmed: Promise<void> | undefined;
      return {
        session: null,
        ...(previous ? { ready: previous } : {}),
        current: () =>
          !engineDisposed &&
          playRoom === room &&
          lifecycle.getBootedGame() === game &&
          link.getWorker() === worker &&
          (isSessionEpochCurrent(sessionMode, initial.epoch) ||
            (initial.phase === "idle" &&
              isSessionEpochCurrent(sessionMode, nextEpoch) &&
              sessionMode.session.phase === "opening")),
        confirming(confirmation) {
          confirmed = confirmation.then((revision) => {
            if (revision !== undefined) room.confirmedRevision = revision;
          });
        },
        finish: () => done.resolve(confirmed),
      };
    }
    const epoch =
      (acquisition || transition) && initial.phase !== "opening" && live === null
        ? nextEpoch
        : initial.epoch;
    const sameRun = () => sameGame() && isSessionEpochCurrent(sessionMode, epoch);
    const ownsOpening = () =>
      sameGame() &&
      (isSessionEpochCurrent(sessionMode, epoch) ||
        isSessionEpochCurrent(sessionMode, initial.epoch));
    const current = (session: ProjectSession | null) =>
      sameRun() && session !== null && liveProjectSession(sessionMode) === session;

    // Join the opening already in flight. Its readiness covers the journal
    // and worker control queries, which can settle with a room request parked.
    return {
      current,
      openingFailed(message) {
        if (ownsOpening()) state.entryProblem = message;
      },
      async session() {
        if (initial.phase === "opening") await initial.task;
        else if (!live && acquisition) {
          const acquired = await acquisition.catch((error: unknown) => {
            if (ownsOpening()) throw error;
            return null;
          });
          if (!acquired || !current(acquired)) return null;
        } else if (
          !live &&
          transition &&
          (!(await transition) || !isModeEpochCurrent(sessionMode, modeEpoch, "create"))
        )
          return null;
        if (!sameRun()) return null;
        const settled = currentSessionState();
        if (settled.phase === "failed") throw settled.error;
        const session = live ?? liveProjectSession(sessionMode);
        if (initial.phase === "opening" && session?.runToken !== initial.runToken) return null;
        if (!session) return null;
        const ready = await session.ready;
        if (!current(session)) return null;
        if (!ready) throw new Error("The project could not open for editing.");
        return session;
      },
    };
  }

  async function ensureConversationProject(): Promise<ProjectSession | null> {
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    if (!game || game.installed) return null;
    if (gaveProjectUp()) throw new Error(PROJECT_GIVEN_UP);
    const existingOpening = matchConversationProjectOpening(sessionMode, game, worker);
    if (existingOpening) return existingOpening;
    const currentState = currentSessionState();
    if (currentState.phase === "opening") {
      const { epoch, task } = currentState;
      await task;
      if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
      const settled = currentSessionState();
      if (settled.epoch !== epoch) return null;
      if (settled.phase === "failed") throw settled.error;
      if (settled.phase !== "open" || settled.session.closed) return null;
      const liveSession = settled.session;
      await liveSession.ready;
      const after = currentSessionState();
      return lifecycle.getBootedGame() === game &&
        link.getWorker() === worker &&
        after.phase === "open" &&
        after.epoch === epoch &&
        after.session === liveSession &&
        !liveSession.closed
        ? liveSession
        : null;
    }
    if (currentState.phase === "open" && !currentState.session.closed) {
      const liveSession = currentState.session;
      const liveEpoch = currentState.epoch;
      await liveSession.ready;
      const after = currentSessionState();
      return lifecycle.getBootedGame() === game &&
        link.getWorker() === worker &&
        after.phase === "open" &&
        after.epoch === liveEpoch &&
        after.session === liveSession &&
        !liveSession.closed
        ? liveSession
        : null;
    }
    const openingTask: Promise<ProjectSession | null> = acquireConversationProject(
      game,
      worker,
      () =>
        matchConversationProjectOpening(sessionMode, game, worker) === openingTask &&
        lifecycle.getBootedGame() === game &&
        link.getWorker() === worker,
    );
    applySessionMode(
      stepSessionMode(sessionMode, {
        type: "startConversationProjectOpening",
        game,
        worker,
        task: openingTask,
      }),
    );
    try {
      return await openingTask;
    } finally {
      applySessionMode(
        stepSessionMode(sessionMode, {
          type: "finishConversationProjectOpening",
          task: openingTask,
        }),
      );
    }
  }

  async function acquireConversationProject(
    game: BootedGame,
    worker: Worker | null,
    isCurrentOpening: () => boolean,
  ): Promise<ProjectSession | null> {
    if (!game.authoredGame)
      throw new Error("The project is unavailable. Reopen the game to continue.");
    const liveSession = activeProjectSession(sessionMode);
    const room = playRoomFor(game, worker);
    if (
      !game.installed &&
      (room || game.authoredGame.projectHistory === undefined) &&
      !(liveSession && !liveSession.closed)
    ) {
      try {
        if (room?.pending) {
          await room.pending;
          if (!isCurrentOpening()) return null;
        }
        await adoptStoredProject(game, STALE_SAVE_MESSAGE);
        if (!isCurrentOpening()) return null;
      } catch (error) {
        if (!isCurrentOpening()) return null;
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
    if (!isCurrentOpening()) return null;
    if (!reply.grant) throw new Error(reply.reason ?? "The project conversation could not open.");
    const opened = await openSession(reply.grant);
    if (!isCurrentOpening()) return null;
    if (opened.status === "failed") throw opened.error;
    return opened.status === "open" && opened.session === liveProjectSession(sessionMode)
      ? opened.session
      : null;
  }
  async function adoptHistorySession(game: BootedGame, boot: HistoryBoot, snapshot: unknown) {
    const worker = link.getWorker();
    const editable = activeProjectSession(sessionMode) !== null || sessionMode.mode === "create";
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (!editable || game.installed || !game.projectId) {
      const controller = await loadAuthoringController();
      await controller.adoptSessionState(game, boot, snapshot);
      // The legacy adoption writes the body; a later Create must open that generation.
      if (game.projectId && !game.installed && lifecycle.getBootedGame() === game)
        game.authoredGame = (await loadAuthoredGame(game.projectId)) ?? game.authoredGame;
      return;
    }
    applySessionMode(stepSessionMode(sessionMode, { type: "resetSession" }));
    pendingProjectRestart.value = null;
    const data = await loadAuthoredGame(game.projectId);
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (data === null) throw new Error("The saved project is missing. Reopen the game.");
    const [{ historyProjectDocuments }, { readProjectDocuments }] = await Promise.all([
      import("../history/historyProject.ts"),
      import("../../../src/authoring/projectDocuments.ts"),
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
    const reply = await link.query("projectCreate", { progressMode: sessionMode.mode });
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    if (!reply.grant) throw new Error(reply.reason ?? "Open this game in Create to edit it.");
    game.authoredGame = data;
    await openSession(reply.grant);
    if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return;
    const session = activeProjectSession(sessionMode);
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
  /** The last sentence with a word the running game does not know, typed since it started. */
  const unknownSentence = shallowRef<Omit<PlayerSentence, "count">>();
  const sentenceToolsLoader = createLazySingleton(() => import("../project/playerSentences.ts"));
  let triedProject = "";
  const pendingSentences: Omit<PlayerSentence, "count">[] = [];
  function loadTried(): void {
    const tools = sentenceToolsLoader.peek();
    if (!tools) return;
    const project = lifecycle.getBootedGame()?.projectId ?? "";
    if (project === triedProject) return;
    triedProject = project;
    playerSentences.value = project ? tools.readPlayerSentences(project) : [];
  }
  async function loadPlayerSentences(): Promise<void> {
    const tools = await sentenceToolsLoader.load();
    loadTried();
    for (const entry of pendingSentences.splice(0))
      playerSentences.value = tools.recordPlayerSentence(playerSentences.value, entry);
    if (triedProject) tools.savePlayerSentences(triedProject, playerSentences.value);
  }
  function syncSentenceObservation(): void {
    link.getWorker()?.postMessage({
      type: "observeSentences",
      enabled: sessionMode.mode === "create",
    } satisfies WorkerInbound);
  }
  link.deps.missedSentence = (msg) => {
    if (sessionMode.mode !== "create") return;
    if (msg.unknown) unknownSentence.value = msg;
    const tools = sentenceToolsLoader.peek();
    if (!tools) {
      pendingSentences.push({ text: msg.text, room: msg.room, unknown: msg.unknown });
      void loadPlayerSentences().catch(() => {});
      return;
    }
    loadTried();
    playerSentences.value = tools.recordPlayerSentence(playerSentences.value, msg);
    if (triedProject) tools.savePlayerSentences(triedProject, playerSentences.value);
  };
  link.deps.projectBooted = (msg) => {
    void openSession(msg.projectAdmission);
    playerSentences.value = [];
    unknownSentence.value = undefined;
    pendingSentences.length = 0;
    triedProject = "";
    loadTried();
    syncSentenceObservation();
    // A link can start an installed game in Create, where the switch to Create opens its parts.
    const game = lifecycle.getBootedGame();
    if (sessionMode.mode === "create" && game?.installed && !game.authoredGame)
      void setProjectMode("create");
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

  const authoringLoader = createLazySingleton(async () => {
    const { useAuthoringController } = await import("../authoring/useAuthoringController.ts");
    return useAuthoringController({
      state,
      getProjectSession: () => mountedProjectSession(sessionMode),
      ensureProjectSession: ensureConversationProject,
      getConversationMode: () => sessionMode.mode,
      getWorker: link.getWorker,
      query: link.query,
      awaitPatched: link.awaitPatched,
      logAgent,
      readFrames: async (req) => (await loadEngineDebug()).readFrames(req),
      pauseEngine,
      resumeEngine,
      getBootedGame: () => lifecycle.getBootedGame(),
      gaveProjectUp,
      setBootedGame: (next) => {
        const previous = lifecycle.getBootedGame();
        lifecycle.setBootedGame(next);
        if (previous !== null && next !== null && previous !== next) {
          applySessionMode(
            stepSessionMode(sessionMode, {
              type: "rebindConversationTransitionGame",
              fromGame: previous,
              toGame: next,
              worker: link.getWorker(),
            }),
          );
        }
      },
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
        copyOpened(remixProjectId);
        writeResumePointer(localStorage, target.locator);
        autosaveController.reset();
        hook.autosave = -1;
      },
      configForGame: (projectId, config) => lifecycle.configForGame(projectId, config),
      getLlmConfig: () => activeLlmConfig,
      getRoomNotes: (room) => roomMap.value?.noteIntentFor(room) ?? [],
      onBehindStorage: tellBehindStorage,
    });
  });
  let authoringRequested = false;
  function loadAuthoringController(): Promise<ReturnType<typeof useAuthoringController>> {
    authoringRequested = true;
    return authoringLoader.load();
  }
  /** The authoring code for the game open now. Null when the player left it during the download. */
  async function loadAuthoringForGame(): Promise<ReturnType<typeof useAuthoringController> | null> {
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    const controller = await loadAuthoringController();
    // A saved copy keeps the worker, and a restart keeps the game.
    return lifecycle.getBootedGame() === game || link.getWorker() === worker ? controller : null;
  }
  async function loadAuthoringForReference(): Promise<ReturnType<typeof useAuthoringController>> {
    const controller = await loadAuthoringForGame();
    if (!controller)
      throw new Error("The game changed. Open it again to add or remove a reference.");
    return controller;
  }

  const testRecorder = useTestRecorder({
    state,
    getWorker: link.getWorker,
    query: link.query,
    logAgent,
    getBootedGame: () => lifecycle.getBootedGame(),
    getProjectSession: () => mountedProjectSession(sessionMode),
    flushAutosave: () => autosaveController.flushAutosave(),
  });

  link.deps.recordingReset = () => {
    testRecorder.reset();
    state.recording.error = "Game run changed. Start Playtest to record the current run.";
  };

  const lifecycle = useGameLifecycle({
    getAmigaRegion: () => amigaSettings.region.value,
    getPcDisplay: () => pcDisplaySettings.display.value,
    wrapBinary: markRaw,
    state,
    hook,
    get audio() {
      return audio;
    },
    logAgent,
    link,
    autosave: autosaveController,
    get authoring() {
      return authoringLoader.peek() ?? null;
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
    pendingEditorChanges: () => unsavedProject.value,
    getDraftSession: () => activeProjectSession(sessionMode),
    flushProject,
    getProjectMode: () => sessionMode.mode,
    getSessionId: () => activeWalkthroughSession,
    nextSessionId: () => ++activeWalkthroughSession,
    takeProject: projectOwner.take,
    acquirePlayOwnership: async (game) => {
      openElsewhere = undefined;
      openedProject = game.installed ? undefined : game.projectId;
      if (openedProject) await projectOwner.take(openedProject);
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
    handleRoomAuthoring: async (req: RoomAuthoringRequest, agent: AgentHandler) => {
      if (engineDisposed) return "";
      const owner = await roomProjectOwner(req.signal);
      if (!owner) return "";
      try {
        if (owner.ready) await owner.ready;
        if (engineDisposed) return "";
        const controller = await loadAuthoringController();
        if (engineDisposed) return "";
        return await controller.handleRoomAuthoring(req, agent, (dir) => sendDirection(dir), owner);
      } finally {
        owner.finish?.();
      }
    },
    // The room answer's authoring checkpoint posts after the hostAnswer —
    // the tape records the state after the cause that produced it — and
    // the saved room's install confirmation reads the game back after it.
    hostAnswered: (req: LlmRequest) => {
      if (req.op === "room") authoringLoader.peek()?.roomAnswered();
    },
    getAgentSession: () => authoringLoader.peek()?.getSession() ?? null,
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

  function dismissPcModal(token: string): void {
    if (token !== state.pcModalClickToken) return;
    link.getWorker()?.postMessage({ type: "pcModalClick", token } satisfies WorkerInbound);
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
    unknownSentence.value = undefined;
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
    const wanted = sessionMode.mode === "play" && state.powerUp.open;
    if (wanted && !held) pauseEngine("powerUp");
    else if (!wanted && held) resumeEngine("powerUp");
  }
  // An Agent that opens or closes on its own, as a finished map build closes
  // it, follows the same rule; only the Agent's own hold changes.
  watch(() => state.powerUp.open, holdAgentPause);
  // Once the room is built, choosing Play asks again. The counter also moves when nothing was
  // built, as when the project opens just after Create was chosen.
  watch(
    () => state.patchTick,
    () => {
      const files = lifecycle.getBootedGame()?.files;
      if (state.returnRoom === null || !files) return;
      const container = openContainer(new Map(Object.entries(files)));
      if (container.getResource("logic", state.returnRoom) === null) return;
      state.returnRoom = null;
      state.returnProblem = "";
    },
    { flush: "sync" },
  );

  let powerUpVisibilityGeneration = 0;
  const openPowerUp: ReturnType<typeof useAuthoringController>["openPowerUp"] = async (...args) => {
    const generation = ++powerUpVisibilityGeneration;
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    const mode = sessionMode.mode;
    state.powerUp.open = true;
    try {
      const controller = await loadAuthoringController();
      if (
        generation !== powerUpVisibilityGeneration ||
        lifecycle.getBootedGame() !== game ||
        link.getWorker() !== worker ||
        sessionMode.mode !== mode
      )
        return;
      await controller.openPowerUp(...args);
    } catch {
      if (
        generation === powerUpVisibilityGeneration &&
        lifecycle.getBootedGame() === game &&
        link.getWorker() === worker &&
        sessionMode.mode === mode
      )
        state.powerUp.error = "Agent could not load. Reload the page and try again.";
    }
  };
  function closePowerUp(): void {
    powerUpVisibilityGeneration++;
    state.powerUp.open = false;
    authoringLoader.peek()?.closePowerUp();
    // A hold taken before the authoring controller loaded ends here.
    if (pauseOwners().includes("powerUp")) resumeEngine("powerUp");
  }
  const submitPowerUp: ReturnType<typeof useAuthoringController>["submitPowerUp"] = async (
    ...args
  ) => {
    const controller = await loadAuthoringForGame();
    if (!controller || !(await conversationTransitionReady()))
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
    getController: () => authoringLoader.peek() ?? null,
    getLoading: () =>
      authoringLoader.pending() ??
      (lifecycle.getBootedGame() !== null &&
      (authoringRequested || activeProjectSession(sessionMode) !== null || state.powerUp.open)
        ? loadAuthoringController()
        : undefined),
    getOwner: () => ({
      game: lifecycle.getBootedGame(),
      worker: link.getWorker(),
      mode: sessionMode.mode,
      modeGeneration: sessionMode.modeEpoch,
      project: mountedProjectSession(sessionMode),
      sessionId: activeWalkthroughSession,
    }),
    publish(config, commit) {
      commit?.();
      activeLlmConfig = config;
    },
  });

  const { startTestRecording, stopTestRecording, cancelTestRecording, saveRecordedTest, runTests } =
    testRecorder;

  const audioLoader = createLazySingleton(async () => {
    const { AgiAudio } = await import("../audio/AgiAudio.ts");
    if (engineDisposed) throw new Error("Engine disposed while loading audio.");
    const instance = new AgiAudio({
      mode: state.soundMode,
      muted: state.soundMuted,
      paused: state.paused,
      amigaRegion: amigaSettings.region.value,
      prewarmed: gameplayAudioGesture.take(),
      onSoundLockChange: (locked) => {
        if (!engineDisposed) state.soundLocked = locked;
      },
    });
    if (engineDisposed) {
      void instance.close();
      throw new Error("Engine disposed while initializing audio.");
    }
    audio = instance;
    state.soundLocked = instance.isLocked;
    detachAudioGesture?.();
    detachAudioGesture = gameplayAudioGesture.attach(() => {
      if (!state.paused && !state.soundMuted) instance.unlockFromGesture();
    });
    audio.setPaused(state.paused);
    if (import.meta.env?.DEV) window.__AGI_AUDIO__ = instance;
    return audio;
  });
  function loadAudio(): Promise<AgiAudio> {
    return audioLoader.load();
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
    if (engineDisposed || state.soundMuted) return Promise.resolve();
    if (audio !== null) {
      audio.unlockFromGesture();
      return Promise.resolve();
    }
    if (!state.paused) gameplayAudioGesture.unlock();
    return loadAudio().then(
      () => undefined,
      (error: unknown) => {
        if (engineDisposed) return undefined;
        throw error;
      },
    );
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
  const runPreparationLoader = createLazySingleton<void>(async () => {
    const [{ useRoomMap }, { useHistoryController }, { useHistoryView }] = await Promise.all([
      import("../world/useRoomMap.ts"),
      import("../history/useHistoryController.ts"),
      import("../history/useHistoryView.ts"),
      loadAudio(),
    ]);
    if (engineDisposed) throw new Error("Engine disposed while preparing run.");
    const nextHistoryController = useHistoryController({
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
    const nextHistoryView = useHistoryView({
      state,
      getWorker: link.getWorker,
      query: link.query,
      getBootedGame: () => lifecycle.getBootedGame(),
      pauseEngine,
      resumeEngine,
      drainHistoryCommits: async () => {
        await activeProjectSession(sessionMode)?.flush();
        await historyController?.drainHistoryCommits();
      },
      highlightRoom: (room) => roomMap.value?.select(room),
      getSession: () => authoringLoader.peek()?.getSession() ?? null,
      adoptSession: adoptHistorySession,
      logAgent,
      closeAgent: closePowerUp,
    });
    const attemptScope = mapScope.run(() => effectScope());
    if (engineDisposed || !attemptScope) {
      nextHistoryController.stopWriterRenewal();
      throw new Error("Engine disposed while preparing room map.");
    }
    let nextRoomMap: ReturnType<typeof useRoomMap> | undefined;
    try {
      nextRoomMap = attemptScope.run(() =>
        useRoomMap({
          state,
          hook,
          getBootedGame: () => lifecycle.getBootedGame(),
          getSession: () => authoringLoader.peek()?.getSession() ?? null,
          pauseEngine,
          resumeEngine,
          pauseWalkthrough: walkthrough.pauseWalkthrough,
          resumeWalkthrough: walkthrough.resumeWalkthrough,
          onWorldEdited: async () => {
            const controller = await loadAuthoringForGame();
            return controller ? controller.persistSessionState() : false;
          },
          buildRoomFromMap: async (room, from, notes, exitName) => {
            const game = lifecycle.getBootedGame();
            const worker = link.getWorker();
            // A project that is opening takes the room, so it comes first.
            const opening = currentSessionState();
            if (opening.phase === "opening") await opening.task;
            if (lifecycle.getBootedGame() !== game && link.getWorker() !== worker) return;
            const built = Promise.withResolvers<void>();
            mapBuild = built.promise;
            try {
              const controller = await loadAuthoringForGame();
              if (!controller) return;
              await controller.buildRoomFromMap(room, from, notes, exitName);
            } finally {
              built.resolve();
            }
          },
        }),
      );
      if (engineDisposed || !nextRoomMap)
        throw new Error("Engine disposed while constructing room map.");
    } catch (error) {
      attemptScope.stop();
      nextHistoryController.stopWriterRenewal();
      throw error;
    }
    historyController = nextHistoryController;
    historyView = nextHistoryView;
    link.deps.handleHistoryView = nextHistoryView.applyReport;
    roomMap.value = nextRoomMap;
  });
  function prepareRun(): Promise<void> {
    return runPreparationLoader.load();
  }

  async function setProjectMode(mode: ProjectMode, restart = false): Promise<boolean> {
    const game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    const existing = matchConversationTransition(sessionMode, mode, game, worker);
    if (existing) return existing;
    applySessionMode(stepSessionMode(sessionMode, { type: "beginModeChange" }));
    const change = sessionMode.modeEpoch;
    if (
      mode !== "create" ||
      !(game?.installed || game?.authoredGame) ||
      activeProjectSession(sessionMode)
    )
      return transitionProjectMode(mode, restart, change);
    const retired = Promise.withResolvers<boolean>();
    const task = Promise.race([transitionProjectMode(mode, restart, change), retired.promise]);
    applySessionMode(
      stepSessionMode(sessionMode, {
        type: "startConversationTransition",
        game,
        worker,
        modeEpoch: change,
        task,
        retire: () => retired.resolve(false),
      }),
    );
    try {
      return await task;
    } finally {
      applySessionMode(
        stepSessionMode(sessionMode, {
          type: "finishConversationTransition",
          modeEpoch: change,
        }),
      );
    }
  }

  async function transitionProjectMode(
    mode: ProjectMode,
    restart: boolean,
    change: number,
  ): Promise<boolean> {
    const prior = sessionMode.mode;
    if (mode === "create") {
      state.checkpointProblem = "";
      state.entryProblem = "";
      state.returnNote = null;
    }
    if (mode === "play" && state.phase === "running") {
      const playGame = lifecycle.getBootedGame();
      const playWorker = link.getWorker();
      let reply: WorkerQueryPayload["projectPlay"];
      try {
        reply = await link.query("projectPlay", restart ? { restart: true } : {});
      } catch (cause: unknown) {
        if (
          !isModeEpochCurrent(sessionMode, change) ||
          lifecycle.getBootedGame() !== playGame ||
          link.getWorker() !== playWorker
        )
          return false;
        state.returnProblem =
          cause instanceof Error && cause.message ? cause.message : "Your game needs a restart.";
        return false;
      }
      if (
        !isModeEpochCurrent(sessionMode, change) ||
        lifecycle.getBootedGame() !== playGame ||
        link.getWorker() !== playWorker
      )
        return false;
      if (!reply.ok) {
        state.returnProblem = reply.reason ?? "Your game needs a restart.";
        state.returnRoom = reply.unbuiltRoom ?? null;
        return false;
      }
      state.returnNote = reply.restartedRoom ?? null;
    }
    if (mode === "play") {
      state.returnProblem = "";
      state.returnRoom = null;
      if (state.status === CONVERSATION_TRANSFER_STATUS) state.status = "";
    }
    applySessionMode(stepSessionMode(sessionMode, { type: "commitMode", modeEpoch: change, mode }));
    if (!isModeEpochCurrent(sessionMode, change, mode)) return false;
    holdAgentPause();
    loadTried();
    syncSentenceObservation();
    let game = lifecycle.getBootedGame();
    const worker = link.getWorker();
    function currentGameBelongsToTransition(): boolean {
      const currentBooted = lifecycle.getBootedGame();
      if (currentBooted === game) return true;
      return (
        currentBooted !== null &&
        sessionMode.conversationTransition?.modeEpoch === change &&
        sessionMode.conversationTransition.worker === worker &&
        sessionMode.conversationTransition.game === currentBooted
      );
    }
    function retainGameOwner(owner: ProjectSession | null, epoch: number): boolean {
      const current = lifecycle.getBootedGame();
      if (current === game) return true;
      // A first chat save can fork a catalog game while Create awaits its reply.
      // The same live session advances its own current-game guard only for that fork.
      if (
        !current ||
        !owner ||
        owner !== activeProjectSession(sessionMode) ||
        owner.closed ||
        !isSessionEpochCurrent(sessionMode, epoch) ||
        link.getWorker() !== worker
      )
        return false;
      game = current;
      return true;
    }
    function rollbackMode(): void {
      applySessionMode(
        stepSessionMode(sessionMode, { type: "rollbackMode", modeEpoch: change, mode: prior }),
      );
      holdAgentPause();
      syncSentenceObservation();
    }
    function refuseOpening(cause: unknown): false {
      if (
        isModeEpochCurrent(sessionMode, change) &&
        currentGameBelongsToTransition() &&
        link.getWorker() === worker
      ) {
        state.status = String(cause);
        state.entryProblem =
          cause instanceof ResourceCommitError && cause.behindStorage
            ? cause.removed
              ? game?.historyLifetime === null
                ? "Create needs a saved game."
                : PROJECT_REMOVED_MESSAGE
              : STALE_SAVE_MESSAGE
            : "Could not open Create. Reload and try again.";
        rollbackMode();
      }
      return false;
    }
    if (mode === "create" && game?.installed && !game.authoredGame && game.historyLifetime) {
      const original = game;
      state.status = CONVERSATION_TRANSFER_STATUS;
      let chats: Awaited<
        ReturnType<ReturnType<typeof useAuthoringController>["prepareConversationTransfer"]>
      >;
      try {
        const controller = await loadAuthoringForGame();
        if (!controller) return false;
        chats = await controller.prepareConversationTransfer();
      } catch (cause: unknown) {
        return refuseOpening(cause);
      }
      const currentBooted = lifecycle.getBootedGame();
      if (
        link.getWorker() !== worker ||
        !isModeEpochCurrent(sessionMode, change, mode) ||
        currentBooted === null
      )
        return false;
      if (currentBooted !== original) {
        // A Play conversation finishing inside prepareConversationTransfer() may fork
        // the catalog game into a remix on the same worker via setBootedGame.
        const reboundToCurrent =
          sessionMode.conversationTransition?.modeEpoch === change &&
          sessionMode.conversationTransition.worker === worker &&
          sessionMode.conversationTransition.game === currentBooted;
        if (!reboundToCurrent || !currentBooted.authoredGame) return false;
        game = currentBooted;
        state.status = "";
      } else {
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
        applySessionMode(
          stepSessionMode(sessionMode, {
            type: "rebindConversationTransitionGame",
            fromGame: original,
            toGame: game,
            worker,
          }),
        );
        state.status = "";
      }
    }
    if (mode !== "create" || !game?.authoredGame || state.phase !== "running") return true;
    if (gaveProjectUp()) {
      rollbackMode();
      return false;
    }
    const acquisition = matchConversationProjectOpening(sessionMode, game, worker);
    if (acquisition) {
      let openingFailure: unknown;
      const acquired = await acquisition.catch((cause: unknown) => {
        openingFailure = cause;
        return null;
      });
      if (
        !isModeEpochCurrent(sessionMode, change, mode) ||
        !retainGameOwner(acquired, sessionMode.session.epoch) ||
        link.getWorker() !== worker ||
        state.phase !== "running"
      )
        return false;
      if (openingFailure !== undefined) return refuseOpening(openingFailure);
      if (!acquired || activeProjectSession(sessionMode) !== acquired) return false;
    }
    const opening = currentSessionState();
    if (opening.phase === "opening") {
      const { runToken: openingRun, epoch: openingEpoch, task } = opening;
      await task;
      const settled = currentSessionState();
      if (
        !isModeEpochCurrent(sessionMode, change, mode) ||
        !retainGameOwner(activeProjectSession(sessionMode), openingEpoch) ||
        link.getWorker() !== worker ||
        settled.epoch !== openingEpoch
      )
        return false;
      if (settled.phase === "failed") return refuseOpening(settled.error);
      if (settled.phase !== "open" || settled.session.runToken !== openingRun) return false;
    }
    // The worker needs the saved cursor before granting a Play-booted game's
    // first editing lane; opening the main-thread session happens afterwards.
    // A session already open for this game opened from a confirmed record,
    // and its writes are generation-checked: its first commit may still be
    // saving, so storage is not asked again.
    const currentSession = activeProjectSession(sessionMode);
    const room = playRoomFor(game, worker);
    if (
      !game.installed &&
      (room || game.authoredGame.projectHistory === undefined) &&
      !(currentSession && !currentSession.closed)
    ) {
      try {
        if (room?.pending) {
          await room.pending;
          if (
            !isModeEpochCurrent(sessionMode, change, mode) ||
            !currentGameBelongsToTransition() ||
            link.getWorker() !== worker
          )
            return false;
        }
        await adoptStoredProject(game, STALE_SAVE_MESSAGE);
        if (
          !isModeEpochCurrent(sessionMode, change, mode) ||
          !retainGameOwner(activeProjectSession(sessionMode), sessionMode.session.epoch) ||
          link.getWorker() !== worker ||
          state.phase !== "running"
        )
          return false;
      } catch (cause) {
        if (
          isModeEpochCurrent(sessionMode, change) &&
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
    const owner = activeProjectSession(sessionMode);
    const ownerEpoch = sessionMode.session.epoch;
    return link
      .query("projectCreate", {
        progressMode: sessionMode.mode,
        ...(data.workspace ? { documents: data.workspace } : {}),
        ...(data.projectHistory ? { history: data.projectHistory } : {}),
      })
      .then(async (reply) => {
        if (
          !isModeEpochCurrent(sessionMode, change, "create") ||
          !retainGameOwner(owner, ownerEpoch) ||
          !game ||
          link.getWorker() !== worker
        )
          return false;
        if (!reply.grant) {
          rollbackMode();
          state.entryProblem = reply.reason ?? "Open this game in Create to edit it.";
          state.status = state.entryProblem;
          refusedCreateEpoch = change;
          return false;
        }
        const existingSession = activeProjectSession(sessionMode);
        if (existingSession && existingSession.runToken !== reply.grant.runToken) {
          await existingSession.flush();
          const saved = await loadAuthoredGame(data.projectId);
          if (
            !isModeEpochCurrent(sessionMode, change, "create") ||
            lifecycle.getBootedGame() !== game ||
            link.getWorker() !== worker
          )
            return false;
          if (saved === null) throw new Error("The saved project is missing. Reopen the game.");
          game.authoredGame = saved;
        }
        const opened = await openSession(reply.grant);
        if (
          !isModeEpochCurrent(sessionMode, change, mode) ||
          link.getWorker() !== worker ||
          !retainGameOwner(activeProjectSession(sessionMode), sessionMode.session.epoch)
        )
          return false;
        if (opened.status === "failed") throw opened.error;
        const liveSession = activeProjectSession(sessionMode);
        if (!liveSession || liveSession.closed || liveSession.runToken !== reply.grant.runToken)
          throw new Error("The project session could not open.");
        return true;
      })
      .catch(refuseOpening);
  }

  async function conversationTransitionReady(): Promise<boolean> {
    const moving = sessionMode.conversationTransition;
    if (!moving) return true;
    if (moving.game !== lifecycle.getBootedGame() || moving.worker !== link.getWorker()) {
      applySessionMode(stepSessionMode(sessionMode, { type: "retireConversationTransition" }));
      return true;
    }
    const mode = sessionMode.mode;
    const completed = await moving.task;
    return isConversationTransitionSatisfied(sessionMode, {
      modeEpoch: moving.modeEpoch,
      expectedMode: mode,
      completed,
      currentGame: lifecycle.getBootedGame(),
      currentWorker: link.getWorker(),
    });
  }

  return {
    /** The room the running game is in, from the worker's cycle heartbeat. */
    currentRoom: computed(() => hook.room),
    /** The running game's cycle count from the same heartbeat; it advances while the game runs. */
    currentCycle: computed(() => hook.cycle),
    playerSentences,
    unknownSentence,
    loadPlayerSentences,
    resolvePlayerSentence(entry: PlayerSentence) {
      const tools = sentenceToolsLoader.peek();
      if (!tools) return;
      playerSentences.value = tools.resolvePlayerSentence(playerSentences.value, entry);
      if (unknownSentence.value?.text === entry.text) unknownSentence.value = undefined;
      if (triedProject) tools.savePlayerSentences(triedProject, playerSentences.value);
    },
    setProjectMode,
    /**
     * The other tab may have typed since it took the game. This tab saves its own unsaved edits
     * first, then opens the project as storage holds it, which also returns control. If its
     * edits cannot be saved, nothing is reopened: it keeps showing them and says so.
     */
    takePlayBack: async () => {
      if (state.takeBack === "busy") return;
      state.checkpointProblem = "";
      state.takeBack = "busy";
      let held: EngineState["takeBack"] = "";
      try {
        // A tab that gave its project up stored everything then.
        if (!gaveProjectUp()) {
          try {
            // A tab behind storage can save no more of its game. Its unsaved edits are stored apart.
            if (!state.staleTab) await engineOptions?.flushWorkspace?.();
          } catch {
            held = "unsaved";
          }
          if ((await activeProjectSession(sessionMode)?.storeDrafts()) === false) held = "unsaved";
        }
        if (held) return;
        if (!(await autosaveController.reloadFromStorage(activeLlmConfig)))
          await progressOwnership.takeBack();
      } catch (cause) {
        if (!(cause instanceof ProjectKeptError)) throw cause;
        held = "kept";
      } finally {
        state.takeBack = held;
      }
    },
    async getConversationAgent() {
      const controller = await loadAuthoringForGame();
      if (!controller) return null;
      for (;;) {
        if (!(await conversationTransitionReady())) return null;
        const game = lifecycle.getBootedGame();
        const worker = link.getWorker();
        const agent = await controller.getConversationAgent();
        if (sessionMode.conversationTransition !== undefined) continue;
        if (lifecycle.getBootedGame() !== game || link.getWorker() !== worker) return null;
        return agent;
      }
    },
    getProjectSession: () => mountedProjectSession(sessionMode),
    projectSave,
    workspacePending,
    flushProject,
    retryProjectSave,
    discardProject,
    async setRoomGeneration(
      projectId: ProjectId,
      enabled: boolean,
      expectedGeneration?: number,
    ): Promise<void> {
      const session = liveProjectSession(sessionMode);
      const game = lifecycle.getBootedGame();
      if (session && game?.projectId === projectId) {
        await session.setRoomGeneration(enabled);
        await session.flush();
        return;
      }
      await setStoredRoomGeneration(projectId, enabled, expectedGeneration);
    },
    previewImageCels(bytes: Uint8Array | null, loops?: readonly number[]): void {
      const session = mountedProjectSession(sessionMode);
      if (session)
        link.getWorker()?.postMessage({
          type: "imageEgoPreview",
          runToken: session.runToken,
          bytes,
          ...(loops ? { loops } : {}),
        } satisfies WorkerInbound);
    },
    pendingProjectRestart,
    repeatingLogic,
    gameStop,
    restartWithChanges() {
      unknownSentence.value = undefined;
      return mountedProjectSession(sessionMode)?.restartWithChanges();
    },
    reenterRoom() {
      return mountedProjectSession(sessionMode)?.reenterRoom();
    },
    submitProjectEdit(
      edit: { changes: readonly ProjectChange[] } & Omit<ProjectCommitMetadata, "time">,
    ) {
      const session = mountedProjectSession(sessionMode);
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
    unsavedRoom: () => authoringLoader.peek()?.unsavedRoom() ?? null,
    stopRoomGeneration: () => authoringLoader.peek()?.stopRoomGeneration(),
    retryRoomGeneration: () => authoringLoader.peek()?.retryRoomGeneration(),
    stopAgent: () => authoringLoader.peek()?.stopAgent(),
    continueAgent: (requestLimit?: number) => authoringLoader.peek()?.continueAgent(requestLimit),
    discardAgent: () => authoringLoader.peek()?.discardAgent(),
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
      link.sendEdit(text);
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
    dismissPcModal,
    submitPrompt,
    ejectGame: lifecycle.ejectGame,
    clearAgentLog,
    logAgent,
    prepareAgentLog,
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
    getAuthoringSession: () => authoringLoader.peek()?.getSession() ?? null,
    getAgentRuntime: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["getAgentRuntime"]>
    ) => (await loadAuthoringController()).getAgentRuntime(...args),
    updateAiConfig,
    openPowerUp(config: LlmConfig) {
      if (sessionMode.mode !== "create") return openPowerUp(config);
      closePowerUp();
      state.powerUp.open = true;
      state.powerUp.mode = "remix";
      return Promise.resolve();
    },
    closePowerUp,
    submitPowerUp,
    listReferences: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["listReferences"]>
    ) => (await loadAuthoringForGame())?.listReferences(...args) ?? [],
    attachRoomReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachRoomReference"]>
    ) => (await loadAuthoringForReference()).attachRoomReference(...args),
    attachCharacterReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachCharacterReference"]>
    ) => (await loadAuthoringForReference()).attachCharacterReference(...args),
    attachStudioReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["attachStudioReference"]>
    ) => (await loadAuthoringForReference()).attachStudioReference(...args),
    detachReference: async (
      ...args: Parameters<ReturnType<typeof useAuthoringController>["detachReference"]>
    ) => (await loadAuthoringForReference()).detachReference(...args),
    isInstalledGame: lifecycle.isInstalledGame,
    currentGame: lifecycle.currentGame,
    getBootedGame: lifecycle.getBootedGame,
    exportCurrentGame: lifecycle.exportCurrentGame,
    inspectUnbuiltExits: lifecycle.inspectUnbuiltExits,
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
      const storageWarning =
        reply.warning ??
        (!durable
          ? "The save loaded in this tab, but browser storage could not save it. Save inside the game or export a backup before leaving."
          : undefined);
      return {
        ok: true,
        ...(reply.room !== undefined ? { room: reply.room } : {}),
        ...(storageWarning ? { storageWarning } : {}),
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
    takeProject: projectOwner.take,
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
    async reloadFromStorage(): Promise<boolean> {
      try {
        return await autosaveController.reloadFromStorage(activeLlmConfig);
      } catch (cause) {
        if (!(cause instanceof ProjectKeptError)) throw cause;
        state.takeBack = "kept";
        return false;
      }
    },
    flushAutosave: async (timeoutMs?: number) => {
      const documents = activeProjectSession(sessionMode)
        ?.flush()
        .catch((cause: unknown) => {
          logAgent("error", `Could not save project documents: ${String(cause)}`);
        });
      const [progress] = await Promise.all([
        autosaveController.flushAutosave(timeoutMs),
        documents,
      ]);
      return progress;
    },
    flushAutosaveDetailed: autosaveController.flushAutosaveDetailed,
    /** Store this session's play history, as Exit does before it leaves. */
    sealHistory: lifecycle.sealHistory,
    lastAutosaveRecord: autosaveController.lastAutosaveRecord,
    loadExecutionDebug,
    get executionDebug() {
      return executionDebugLoader.peek()!;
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
