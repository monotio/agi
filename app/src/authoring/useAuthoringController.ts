import { ref, watch } from "vue";
import { PROFILES, detectProfile, type ProfileId } from "../../../src/runtime/profile.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { appendAgentTasks, type AgentChats } from "../../../src/agent/chats.ts";
import { readProjectWorkspace } from "../../../src/authoring/projectWorkspace.ts";
import type { AgentSession } from "../agent/agentSession.ts";
import {
  AuthoringLoadError,
  loadAuthoringStack,
  type AuthoringLoader,
} from "../agent/authoringLoader.ts";
import type { AgentHandler, LlmRequest } from "../agent/hostRequests.ts";
export type RoomAuthoringRequest = LlmRequest & { readonly signal?: AbortSignal };
import type { AgentRunState } from "../agent/agentRun.ts";
import type { AgentLogEntry } from "../agent/agentLog.ts";
import { withFinishReport } from "../../../src/agent/finishReport.ts";
import type { LlmConfig } from "../agent/llmClient.ts";
import type { AgentFrame, FrameRequest } from "../../../src/agent/frames.ts";
import { continuationTranscript } from "../archive/projectConversation.ts";
import { gameRevision, updateBootedResources } from "../project/gameMetadata.ts";
import { buildWordsTok, parseWordsTok } from "../../../src/logic/words.ts";
import { ProviderRequestError, type ProviderFailureKind } from "../agent/providerFailure.ts";
import { openContainer } from "../../../src/container/container.ts";
import {
  getCachedGameMeta,
  loadAuthoredGame,
  applyConversationSnapshot,
  loadGameConversation,
  saveAuthoredGameWithLifetime,
  saveGameConversationUpdate,
  updateAuthoredGameFiles,
  updateAuthoredReferences,
  updateGameConversation,
  updateProjectConversation,
  type CachedGameData,
  type ConversationUpdate,
} from "../project/gameStorage.ts";
import {
  advanceAuthoring,
  advanceConversation,
  confirmSaved,
  hydrateAuthoring,
  installSaved,
  markBehindStorage,
  needsReload,
  requireSaved,
  ResourceCommitError,
  writeOverSaved,
  type RunningGame,
  type SavedBase,
  type SavedFiles,
  type SavedProject,
} from "../project/projectTransaction.ts";
import {
  REFERENCE_COUNT_LIMIT,
  roomReference,
  stageCharacterView,
  viewReference,
  type DecodedImage,
  type StoredReference,
} from "../references/referenceArt.ts";
import type { CharacterSheetSpec, SheetFacing } from "../../../src/view/characterSheet.ts";
import { createAuthoringState } from "../../../src/agent/authoringState.ts";
import { readWorld } from "../../../src/authoring/world.ts";
import { worldRevision, type WorldPlan } from "../../../src/agent/worldPlan.ts";
import { StaleProposalError } from "../../../src/authoring/projectModel.ts";
import { partBaseOf } from "../project/projectPartDraftRule.ts";
import { mergePart } from "../project/projectPartMerge.ts";
import type { BootedGame } from "../project/gameTypes.ts";
import { bindProgressTarget } from "../project/progressBinding.ts";
import { projectProgressTarget } from "../project/progressTarget.ts";
import { requireProjectId, type ProjectId } from "../../../src/gameIdentity.ts";
import type { LogAgentFn } from "../play/useInputController.ts";
import type { WorkerInbound, WorkerQueryFn } from "../worker/workerProtocol.ts";
import type { ConversationAgent } from "../agent/installedConversation.ts";
import type { borrowWorkspaceAgent, WorkspaceAgentRuntime } from "../agent/workspaceAgent.ts";
import { WorkerQueryTimeoutError, type AwaitPatchedFn } from "../engine/workerQueries.ts";
import type { HistoryBoot } from "../../../src/agent/history.ts";
import { base64ToBytes } from "../../../src/crypto.ts";
import { pendingReferences, removePendingReference } from "../references/referenceUploadState.ts";

export interface RoomGenerationUiState {
  room: number;
  busy: boolean;
  error: string;
  /** What kind of request failure `error` is about; it picks the buttons beside Retry. */
  failure?: ProviderFailureKind | undefined;
  feedStartSeq?: number;
}

/** Remix bubble state; the transcript slice is the live tool-call feed. */
export interface PowerUpUiState {
  mode: "ask" | "remix" | "room";
  messages: { role: "user" | "assistant"; text: string }[];
  open: boolean;
  needsConfig: boolean;
  /** An agent turn is in flight; the prompt line is disabled. */
  busy: boolean;
  /** The Agent is still opening. AI settings stay available: saving waits for the opening. */
  opening?: boolean;
  /** Index into agentLog where this remix turn's feed begins. */
  feedStart: number;
  /** Sequence cursor in agentLog where this remix turn's feed begins. */
  feedStartSeq?: number;
  /** The agent's closing sentence, once it has one. */
  reply: string;
  /** Room the world froze in. */
  room: number;
  error: string;
  /** Storage moved past the running game: the panel offers a reload from storage. */
  offerReload?: boolean;
}

/**
 * The refusal a stale authoring turn ends with — plain text for the
 * agent panel, matching the wording a commit's `behindStorage` refusal
 * points at: only reloading the game from storage continues.
 */
const STALE_TURN_MESSAGE =
  "The game was changed elsewhere while the agent worked, so nothing was applied. Reload the game, then ask again.";

/**
 * The refusal of a conversation or session save whose project moved past
 * the running game: nothing was written over the newer save, and only
 * reloading the game from storage continues.
 */
export { STALE_SAVE_MESSAGE } from "../project/projectTransaction.ts";
import { STALE_SAVE_MESSAGE } from "../project/projectTransaction.ts";

/**
 * The physical address an installed edition's conversation record lives
 * under — the bound `installed:` locator, never the folder, hash or alias
 * spellings two distinct folders can share. An edition with no bound
 * target has no addressable record.
 */
function installedConversationLocator(game: BootedGame): string | null {
  if (!game.installed) return null;
  return game.progressTarget?.kind === "installed" ? game.progressTarget.locator : null;
}

/** The conversation half of `author`'s record: what a turn that wrote no resources grew. */
function conversationOf(author: AgentSession): ConversationUpdate {
  return {
    ...author.getProviderContext(),
    transcript: author.getTranscript(),
    sessionId: author.getSessionId(),
    chat: author.getMessages(),
  };
}

/** A finished room for an open project, and the documents that it was made from. */
interface ProjectRoom {
  readonly project: ProjectSession;
  readonly base: ProjectSnapshot;
  readonly state: AgentSession["state"];
  readonly changes: readonly ProjectChange[];
}

/** The project lane captured when the worker asks for a room. */
export interface RoomProjectOwner {
  readonly session: ProjectSession | null | (() => Promise<ProjectSession | null>);
  current(session: ProjectSession | null): boolean;
  openingFailed?(message: string): void;
  confirming?(confirmation: Promise<string | undefined>): void;
}

export interface AuthoringControllerOptions {
  readonly state: {
    phase: "idle" | "loading" | "running" | "error";
    powerUp: PowerUpUiState;
    agentTask: AgentRunState | null;
    roomGeneration?: RoomGenerationUiState | null;
    readonly agentLog: readonly AgentLogEntry[];
    readonly profile: string | null;
    /** Bumped on each committed world change so plan surfaces re-derive. */
    worldTick: number;
    /** The world revision the last confirmed durable write carried. */
    planDurableRev: string;
    /** A sentence over the running game. */
    entryProblem?: string;
  };
  readonly getWorker: () => Worker | null;
  readonly query: WorkerQueryFn;
  /** Settles when the worker acks a patch holding the named bytes. */
  readonly awaitPatched: AwaitPatchedFn;
  readonly logAgent: LogAgentFn;
  readonly readFrames: (req: FrameRequest) => Promise<AgentFrame[]>;
  readonly pauseEngine: (owner: string) => void;
  readonly resumeEngine: (owner: string) => void;
  readonly getProjectSession?: () => ProjectSession | null;
  readonly ensureProjectSession?: () => Promise<ProjectSession | null>;
  readonly getConversationMode?: () => "play" | "create";
  readonly getBootedGame: () => BootedGame | null;
  readonly setBootedGame: (game: BootedGame | null) => void;
  /** Another tab has the game, and this one stored all it had: Take back is its only offer. */
  readonly gaveProjectUp?: () => boolean;
  readonly flushAutosave: (timeoutMs?: number) => Promise<unknown>;
  readonly getAutosaveWrite: () => Promise<boolean>;
  readonly clearAutosave: (targetKey: string) => void;
  readonly onRemixCreated?: ((remixProjectId: ProjectId) => void) | undefined;
  readonly configForGame?: ((projectId: ProjectId, fallback: LlmConfig) => LlmConfig) | undefined;
  readonly getLlmConfig?: (() => LlmConfig) | undefined;
  /** Player intent pinned on the map for a room — attached to room requests. */
  readonly getRoomNotes?: ((room: number) => string[]) | undefined;
  /** Loads the AI authoring stack on first use; tests pass a fake. */
  readonly loadAuthoring?: AuthoringLoader | undefined;
  /**
   * A saved room the running game did not confirm installing: the game is
   * behind storage, and only a reload continues. No panel is waiting then.
   */
  readonly onBehindStorage?: (() => void) | undefined;
}

export interface AuthoringController {
  getConversationAgent(): Promise<ConversationAgent | null>;
  prepareConversationTransfer(): Promise<AgentChats | null>;
  openPowerUp(config: LlmConfig): Promise<void>;
  closePowerUp(): void;
  submitPowerUp(instruction: string, referenceIds?: readonly string[]): Promise<void>;
  stopAgent(): void;
  continueAgent(requestLimit?: number): void;
  discardAgent(): void;
  /** `keyRemoved` lets paused work keep waiting without a key; otherwise it needs one. */
  updateAiConfig(config: LlmConfig, commit?: () => void, keyRemoved?: boolean): Promise<void>;
  /**
   * Persist files the running game already holds (Exit) with the session
   * describing them; the booted game follows. Rejects as stale when storage
   * moved past the running game.
   */
  persistRemix(
    game: BootedGame,
    author: AgentSession,
    files: Record<string, Uint8Array>,
  ): Promise<void>;
  createGameSession(game: BootedGame, config: LlmConfig): Promise<AgentSession>;
  attachSessionRuntime(s: AgentSession, game: BootedGame): void;
  getOrCreateSession(game: BootedGame, config: LlmConfig): Promise<AgentSession>;
  getSession(): AgentSession | null;
  setSession(s: AgentSession | null): void;
  getAgentRuntime(): WorkspaceAgentRuntime;
  resetSession(): void;
  stopRoomGeneration(): void;
  retryRoomGeneration(): void;
  handleRoomAuthoring(
    req: RoomAuthoringRequest,
    agent: AgentHandler,
    sendDirection: (dir: number) => void,
    projectOwner?: RoomProjectOwner,
  ): Promise<string>;
  /**
   * The link posted the answer to a room request: a saved room's install
   * confirmation proceeds, and the tape's checkpoint follows the answer.
   */
  roomAnswered(): void;
  /**
   * A room that AI makes lives in this page only until it is saved, also while it waits for
   * Continue or Retry. Whatever would end the page's game asks this first and leaves it alone.
   */
  unsavedRoom(): "building" | "waiting" | null;
  /** Author one planned room's resources into the running game (map build). */
  buildRoomFromMap(room: number, from: number, notes: string[], exitName?: string): Promise<void>;
  /** Persist the session's authoring state; false when storage refused or
   *  there is no project to write to. A map edit gives the plan it changed,
   *  and only that change goes into an open project; without one, a Retry
   *  finishes the saves that are on their way. Rejects as stale
   *  (STALE_SAVE_MESSAGE) when the project moved past the running game. */
  persistSessionState(before?: WorldPlan): Promise<boolean>;
  /** Post the session's authoring state as a tape checkpoint. */
  postSessionSnapshot(author?: AgentSession | null): void;
  /**
   * The session leg of a history adoption: install the state belonging to
   * the adopted boot, then bring the booted game and stored project to the
   * same revision. A failure leaves the session's adoption hold set.
   */
  adoptSessionState(game: BootedGame, boot: HistoryBoot, snapshot: unknown): Promise<void>;
  assembleExportData(
    data: CachedGameData,
    game: BootedGame,
    session: AgentSession | null,
    files: Record<string, Uint8Array>,
  ): CachedGameData;
  /** Reference art stored with the booted project (empty for installed games). */
  listReferences(): Promise<StoredReference[]>;
  /** Store a decoded image as a room reference under the current identity. */
  attachRoomReference(decoded: DecodedImage, room: number, brief: string): Promise<StoredReference>;
  /**
   * Convert declared pose rows into the staged VIEW and store the reference.
   * Throws the converter's named constraint on unusable input — nothing is
   * stored when conversion fails.
   */
  attachCharacterReference(
    sheets: readonly { decoded: DecodedImage; facing: SheetFacing }[],
    spec: CharacterSheetSpec,
    view: number,
    brief: string,
  ): Promise<StoredReference>;
  /**
   * Store a decoded image as reference art for a room or a view, the way a
   * the editor's agent attaches it: to that one request, off the chat's next message.
   */
  attachStudioReference(
    decoded: DecodedImage,
    target: { readonly kind: "room" | "view"; readonly num: number },
    brief: string,
  ): Promise<StoredReference>;
  /** Remove a stored reference; its bytes leave the project record. */
  detachReference(id: string): Promise<void>;
}

const ROOM_NOT_SAVED = "Browser storage could not save the room. Retry or discard.";
const GAME_SILENT = "The game did not answer. Retry or discard.";
const ROOM_ONLY_PLAYS =
  "The new room is in this game but not saved. Open the game again to play without it.";

function askBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

/** A part of the Agent that did not download reads as one plain sentence. */
const downloaded = <T>(part: Promise<T>): Promise<T> =>
  part.catch((cause: unknown) => {
    throw new AuthoringLoadError({ cause });
  });

export function useAuthoringController(options: AuthoringControllerOptions): AuthoringController {
  const {
    state,
    getWorker,
    query,
    logAgent,
    readFrames,
    pauseEngine,
    resumeEngine,
    getBootedGame,
    setBootedGame,
    gaveProjectUp,
    flushAutosave,
    getAutosaveWrite,
    onRemixCreated,
    configForGame,
    getLlmConfig,
    getRoomNotes,
    loadAuthoring = loadAuthoringStack,
    onBehindStorage,
  } = options;

  const projectTurnBases = new WeakMap<BootedGame, ProjectSnapshot>();
  let session: AgentSession | null = null;
  let activeAskAgent: ReturnType<typeof borrowWorkspaceAgent> | null = null;
  let conversationAgent: ConversationAgent | null = null;
  let powerUpOpening: {
    promise: Promise<void>;
    owner: { project: ProjectSession | null | undefined; opening: number };
  } | null = null;
  let installedConversation: {
    game: BootedGame;
    opening: Promise<{ agent: ConversationAgent; dispose(): void }>;
  } | null = null;
  let requestGeneration = 0;
  let openingGeneration = 0;
  const roomActive = ref(false);
  const mapBuildActive = ref(false);
  let cancelRoomAuthoring: (() => void) | null = null;
  let recoverRoom: ((retry: boolean) => void) | null = null;
  let planSaveTail: Promise<void> = Promise.resolve();
  /** Map edits on their way into the project. */
  let planSaves = 0;
  /** The room request whose saved room waits for the link to post its answer. */
  let roomDelivery: { resolve: () => void; reject: (error: Error) => void } | null = null;
  let publishAnsweredRoom: (() => Promise<void>) | null = null;
  let answeredRoomTurn: object | null = null;

  const engineSource = {
    objects: () => query("objects"),
    state: () => query("state"),
  };
  const checkpointSource = () => query("checkpoint");

  /**
   * Capture the revision a turn builds on and return its commit gate: the
   * booted game must still be this one, and storage must still hold that
   * revision and the authoring content this tab holds (requireSaved) while
   * the staged result may land. A commit saved elsewhere, or one whose install
   * never reached the running game, leaves the project ahead of the live
   * state; refusing there discards the turn like a failed one instead of
   * overwriting the saved edit. Installed editions have no project record
   * to protect.
   */
  function turnBaseGuard(game: BootedGame | null, prepared?: ProjectSnapshot): () => Promise<void> {
    // An open project can be ahead of its game, which takes some changes later.
    const revision = prepared?.lastAdmissibleBuild!.identity.revision ?? game?.revision;
    const capture = prepared ?? options.getProjectSession?.()?.model.capture();
    if (game && capture) projectTurnBases.set(game, capture);
    return async () => {
      if (getBootedGame() !== game)
        throw new ResourceCommitError("stale", STALE_TURN_MESSAGE, { behindStorage: true });
      if (!game || game.installed || !game.projectId) return;
      try {
        await requireSaved(game, { revision, authoring: true, message: STALE_TURN_MESSAGE });
      } catch (error) {
        // The project has closed, and the hero's door has no place to say why.
        if (prepared && error instanceof ResourceCommitError && !error.removed) onBehindStorage?.();
        throw error;
      }
    };
  }

  /** The record the running game confirmed, as a conversation or authoring write must still find it. */
  function sessionBase(authoring: boolean): SavedBase {
    return { authoring, conversation: true, message: STALE_SAVE_MESSAGE };
  }

  /**
   * Save `author`'s conversation and authoring state (its sources and
   * bindings describe the bytes) over the record this game runs — an
   * authoring write: storage must still hold this game's revision and the
   * authoring content this tab holds. A newer save (another tab, a commit the
   * game never loaded) refuses as stale with STALE_SAVE_MESSAGE; `files` (a
   * history adoption's) ride the same write. False when storage itself
   * refused.
   */
  async function saveSessionRecord(
    game: BootedGame,
    author: AgentSession,
    files?: Record<string, Uint8Array>,
  ): Promise<boolean> {
    const project = options.getProjectSession?.();
    if (project) {
      const { submitAgentState } = await import("../agent/projectTurn.ts");
      await submitAgentState({
        session: project,
        base: projectTurnBases.get(game) ?? project.model.capture(),
        state: author.state,
        profileId: author.state.profile.id,
        label: "Updated game",
      });
      const tasks = author.getBackgroundChats();
      if (tasks.length)
        await project.saveChats(appendAgentTasks({ chats: project.chats() }, tasks));
      await project.flush();
      return project.saveStatus().state === "saved";
    }
    const authoringState = author.getAuthoringState();
    const { provider, model } = author.getProviderContext();
    const transcript = author.getTranscript();
    const sessionId = author.getSessionId();
    const backgroundChats = author.getBackgroundChats();
    let written: SavedProject | undefined;
    const saved = await writeOverSaved(game, sessionBase(true), (snapshot) => {
      written = snapshot;
      return updateGameConversation(
        game.projectId!,
        transcript,
        sessionId,
        authoringState,
        provider,
        model,
        files,
        snapshot.generation,
        backgroundChats,
      );
    });
    if (saved) {
      advanceAuthoring(game, authoringState);
      advanceConversation(
        game,
        applyConversationSnapshot(written?.data, {
          provider,
          model,
          transcript,
          sessionId,
          chat: authoringState["chat"],
          backgroundChats,
        }),
      );
    }
    return saved;
  }

  /**
   * Save only the conversation `author` grew (see ConversationUpdate) —
   * an agent request, an AI settings change. The stored
   * authoring content is left as it is, so another tab's label, lock or
   * binding survives it; the record must still hold this game's revision.
   */
  async function saveConversationRecord(game: BootedGame, author: AgentSession): Promise<boolean> {
    const project = options.getProjectSession?.();
    if (project) {
      await project.flush();
      return true;
    }
    if (game.installed) {
      // The instance's own physical record: editions that share a hash or
      // alias never share a conversation, and a released spelling is never
      // the address. An unbound edition has no record to write.
      const locator = installedConversationLocator(game);
      if (locator === null) return false;
      await saveGameConversationUpdate(locator, conversationOf(author));
      return true;
    }
    const update = conversationOf(author);
    let written: SavedProject | undefined;
    const saved = await writeOverSaved(game, sessionBase(false), (snapshot) => {
      written = snapshot;
      return updateProjectConversation(game.projectId!, update, snapshot.generation);
    });
    if (saved) advanceConversation(game, applyConversationSnapshot(written?.data, update));
    return saved;
  }

  /** An open project as a paid room builds on it: saved, so nothing is spent while storage refuses. */
  async function refreshProjectTask(project: ProjectSession, author: AgentSession) {
    const { refreshProjectAgent } = await import("../agent/projectTurn.ts");
    // An Update that goes in during the save is saved too.
    let saving: string;
    do {
      saving = project.model.capture().documentId;
      await project.flush(true);
    } while (saving !== project.model.capture().documentId);
    return refreshProjectAgent(project, author.state, author.state.profile.id);
  }

  async function createGameSession(game: BootedGame, config: LlmConfig): Promise<AgentSession> {
    const stack = await loadAuthoring();
    const authored = game.installed ? null : await loadAuthoredGame(game.projectId!);
    const installedLocator = game.installed ? installedConversationLocator(game) : null;
    const cached = game.installed
      ? installedLocator === null
        ? undefined
        : await loadGameConversation(installedLocator)
      : authored;
    // The reads answered after the capture: a superseding boot owns the
    // slot now, and this session must not hydrate its game or be installed.
    if (getBootedGame() !== game)
      throw new Error("The game changed while the session loaded. Try again.");
    // The session holds this record's authoring content from now on: one
    // another tab changed since boot leaves the game stale for authoring.
    hydrateAuthoring(game, cached?.authoringState, authored?.workspace ?? null);
    advanceConversation(game, cached ?? undefined);
    return stack.AgentSession.fromAuthoredData(
      config,
      logAgent,
      game.files,
      game.words,
      cached ? continuationTranscript(cached, config.provider, config.model) : undefined,
      cached?.provider === config.provider && cached.model === config.model
        ? cached.sessionId
        : undefined,
      cached?.authoringState,
      authored?.library?.profile,
    );
  }

  function getAgentRuntime(): WorkspaceAgentRuntime {
    const game = getBootedGame();
    let revision: string | undefined = game?.revision;
    const admittedRevisions: string[] = [];
    const worker = getWorker();
    const project = options.getProjectSession?.();
    function assertOwner() {
      if (
        getBootedGame() !== game ||
        getWorker() !== worker ||
        options.getProjectSession?.() !== project ||
        project?.closed
      )
        throw new Error("The running game changed. Send the request again.");
    }
    function assertCurrent() {
      assertOwner();
      const installed = admittedRevisions.indexOf(game?.revision ?? "");
      if (installed >= 0) {
        revision = admittedRevisions[installed];
        admittedRevisions.splice(0, installed + 1);
      }
      if (game?.revision !== revision)
        throw new Error("The running game changed. Send the request again.");
    }
    return {
      advanceRevision(before, after, nativeAdmission) {
        assertOwner();
        // The step went in on the game as it is, so reads follow that game, whoever changed it last.
        // Deferred admission may install either revision later.
        revision = game?.revision;
        if (!nativeAdmission) return;
        if (revision === after) admittedRevisions.length = 0;
        else admittedRevisions.push(before, after);
      },
      nativeFiles: async () => {
        assertCurrent();
        if (!worker) return null;
        const files = await query("exportFiles");
        assertCurrent();
        if (!files) throw new Error("The running game is unavailable. Send the request again.");
        return files;
      },
      frames: {
        read: async (...args) => {
          assertCurrent();
          const frames = await readFrames(...args);
          assertCurrent();
          return frames;
        },
      },
      engine: {
        state: async () => {
          assertCurrent();
          const value = await query("state");
          assertCurrent();
          return value;
        },
        objects: async () => {
          assertCurrent();
          const value = await query("objects");
          assertCurrent();
          return value;
        },
      },
      checkpoint: async () => {
        assertCurrent();
        const value = await query("checkpoint");
        assertCurrent();
        return value;
      },
      roomNotes: (room) => {
        assertCurrent();
        return getRoomNotes?.(room) ?? [];
      },
      referenceArt: async (ids) => {
        assertCurrent();
        const value = await projectReferenceArt(ids);
        assertCurrent();
        return value;
      },
    };
  }

  function attachSessionRuntime(s: AgentSession, game: BootedGame): void {
    s.state.readCommittedTests = () => {
      const project = options.getProjectSession?.();
      if (project) return project.model.capture().read("tests")?.content;
      if (game.authoredGame?.workspace)
        return readProjectWorkspace(game.authoredGame.workspace)["tests"];
      return (game.authoredGame?.files ?? game.files)["TESTS.JSON"];
    };
    s.setRuntime({
      frames: { read: readFrames },
      engine: engineSource,
      checkpoint: checkpointSource,
      // Map-pinned intent is visible to read_room for any room the
      // agent inspects, not just the one a request names.
      roomNotes: (room) => getRoomNotes?.(room) ?? [],
      referenceArt: projectReferenceArt,
    });
    // Baseline checkpoint: the tape names the state this session begins
    // from, so a rewind to before its first commit restores it intact.
    if (getBootedGame() === game) postSessionSnapshot(s);
  }

  async function getOrCreateSession(game: BootedGame, config: LlmConfig): Promise<AgentSession> {
    takeSavedSettings();
    if (!session) {
      session = await createGameSession(game, config);
    }
    return session;
  }

  function unsavedRoom(): "building" | "waiting" | null {
    if (!roomActive.value && !mapBuildActive.value) return null;
    return state.roomGeneration?.error || state.agentTask?.status === "paused"
      ? "waiting"
      : "building";
  }

  // Create with AI lives in this page only too, so the browser asks before it leaves either.
  watch(
    () => {
      const status = state.agentTask?.status;
      return (
        unsavedRoom() !== null ||
        (activeAskAgent === null && (status === "running" || status === "paused"))
      );
    },
    (unfinished) => {
      if (typeof window === "undefined") return;
      if (unfinished) window.addEventListener("beforeunload", askBeforeLeaving);
      else window.removeEventListener("beforeunload", askBeforeLeaving);
    },
    { flush: "sync" },
  );

  function getSession(): AgentSession | null {
    return session;
  }

  /** The next room takes the AI settings that were saved while the last one was made. */
  function takeSavedSettings(): void {
    const config = session?.savedSettings;
    if (config && session!.task.snapshot().status === "idle")
      session = session!.reconfigure(config);
  }

  /** Saved AI settings replace the session but keep its authored state, so `author`'s work goes on. */
  function continues(author: AgentSession | null): boolean {
    return session?.state === author?.state;
  }

  function setSession(s: AgentSession | null): void {
    if (session !== s) cancelAnsweredRoom();
    session = s;
  }

  function resetSession(): void {
    requestGeneration++;
    conversationAgent = null;
    powerUpOpening = null;
    const installed = installedConversation;
    installedConversation = null;
    if (installed)
      void installed.opening.then(
        (owner) => owner.dispose(),
        () => {},
      );
    activeAskAgent?.leave();
    activeAskAgent = null;
    stopRoomGeneration();
    session?.task.cancel();
    session = null;
  }

  /** The game's one conversation: the project's own, or an installed edition's stored chats. */
  async function getConversationAgent(): Promise<ConversationAgent | null> {
    const booted = getBootedGame();
    const config = getLlmConfig?.();
    if (!booted || !config) return null;
    const project =
      options.getProjectSession?.() ??
      (!booted.installed ? await options.ensureProjectSession?.() : null);
    if (getBootedGame() !== booted) return null;
    if (!booted.installed && !project)
      throw new Error("The project conversation could not open. Reopen the game and try again.");
    if (project) {
      const { borrowWorkspaceAgent } = await downloaded(import("../agent/workspaceAgent.ts"));
      if (getBootedGame() !== booted || options.getProjectSession?.() !== project) return null;
      const agent = borrowWorkspaceAgent({
        session: project,
        profileId: project.model.capture().lastAdmissibleBuild!.identity.profileId,
        config: getLlmConfig!,
        runtime: getAgentRuntime,
      });
      conversationAgent = agent;
      return agent;
    }
    if (installedConversation?.game === booted) return (await installedConversation.opening).agent;
    const opening = downloaded(import("../agent/installedConversation.ts")).then(
      ({ createInstalledConversation }) =>
        createInstalledConversation({
          game: booted,
          locator: installedConversationLocator(booted),
          ...(state.profile && Object.hasOwn(PROFILES, state.profile)
            ? { profileId: state.profile as ProfileId }
            : {}),
          config: getLlmConfig!,
          runtime: getAgentRuntime,
        }),
    );
    installedConversation = { game: booted, opening };
    const owner = await opening.catch((error: unknown) => {
      if (installedConversation?.opening === opening) installedConversation = null;
      throw error;
    });
    if (getBootedGame() !== booted) {
      owner.dispose();
      return null;
    }
    conversationAgent = owner.agent;
    return owner.agent;
  }

  async function prepareConversationTransfer(): Promise<AgentChats | null> {
    const agent = await getConversationAgent();
    if (!agent) return null;
    if (agent.busy)
      await new Promise<void>((resolve) => {
        const off = agent.subscribe(() => {
          if (!agent.busy) {
            off();
            resolve();
          }
        });
        if (!agent.busy) {
          off();
          resolve();
        }
      });
    await agent.setAside();
    return {
      format: "monotio.agi.chats",
      version: 1,
      active: agent.current().id,
      chats: agent.chats(),
    };
  }

  /** Open the Agent for the current room; the game stands still meanwhile. */
  async function openPowerUp(config: LlmConfig): Promise<void> {
    if (powerUpOpening) return powerUpOpening.promise;
    if (state.powerUp.busy) {
      pauseEngine("powerUp");
      state.powerUp.open = true;
      return;
    }
    const owner = { project: options.getProjectSession?.(), opening: ++openingGeneration };
    const opening = { promise: preparePowerUp(config, owner), owner };
    powerUpOpening = opening;
    try {
      await opening.promise;
    } finally {
      if (powerUpOpening === opening) powerUpOpening = null;
    }
  }

  async function preparePowerUp(
    config: LlmConfig,
    owner: { project: ProjectSession | null | undefined; opening: number },
  ): Promise<void> {
    if (state.powerUp.busy) return;
    if (state.powerUp.open && state.powerUp.mode === "room") return;
    const generation = requestGeneration;
    const currentOpening = () =>
      generation === requestGeneration && owner.opening === openingGeneration;
    if (state.powerUp.mode === "room") state.powerUp.mode = "remix";
    pauseEngine("powerUp");
    state.powerUp.open = true;
    state.powerUp.busy = true;
    state.powerUp.opening = true;
    state.powerUp.reply = "";
    // A game behind a newer save keeps saying so until it reloads.
    const current = getBootedGame();
    const behind = current !== null && !gaveProjectUp?.() && needsReload(current);
    state.powerUp.error = behind ? STALE_SAVE_MESSAGE : "";
    state.powerUp.offerReload = behind;
    // Whether a model is connected is known before the engine answers: the
    // drawer opens on Connect AI, never on a prompt line that then vanishes.
    state.powerUp.needsConfig = session
      ? !session.isConfigured()
      : getBootedGame() !== null && config.provider !== "stub" && !config.apiKey.trim();
    state.powerUp.feedStart = state.agentLog.length;
    state.powerUp.feedStartSeq = (state.agentLog.at(-1)?.seq ?? 0) + 1;
    try {
      const engineState = await query("state");
      if (!currentOpening()) return;
      state.powerUp.room = Number(engineState?.room ?? 0);
      await getConversationAgent();
      if (!currentOpening()) return;
      owner.project = options.getProjectSession?.();
      state.powerUp.needsConfig = config.provider !== "stub" && !config.apiKey.trim();
    } catch (e) {
      if (currentOpening()) {
        const message = e instanceof Error ? e.message : String(e);
        state.powerUp.error =
          e instanceof WorkerQueryTimeoutError
            ? "The game did not answer. Reopen the Agent to try again."
            : message;
      }
    } finally {
      if (currentOpening()) {
        state.powerUp.busy = false;
        state.powerUp.opening = false;
      }
    }
  }

  /** Apply shared AI settings to the next turn without replacing authored game state. */
  async function updateAiConfig(
    config: LlmConfig,
    commit?: () => void,
    keyRemoved = false,
  ): Promise<void> {
    const generation = requestGeneration;
    const game = getBootedGame();
    const currentSession = session;
    const mode = options.getConversationMode?.();
    const opening = powerUpOpening;
    const openedProject = options.getProjectSession?.();
    if (opening) await opening.promise;
    let ownerProject = openedProject ?? opening?.owner.project;
    // An opening whose engine query failed ends before it adopts the Agent's conversation
    // project. The Agent panel still opens that project for this game, and its first chat save
    // turns a catalog game into the player's own copy. The Save waits for the project and belongs
    // to it, as after an opening that finished; a project that cannot open leaves the game check.
    if (
      !ownerProject &&
      opening &&
      mode !== undefined &&
      options.ensureProjectSession &&
      opening.owner.opening === openingGeneration &&
      generation === requestGeneration
    )
      ownerProject = await options.ensureProjectSession().catch(() => null);
    function requireConfigOwner(): void {
      if (
        generation !== requestGeneration ||
        session !== currentSession ||
        options.getConversationMode?.() !== mode ||
        (ownerProject && (ownerProject.closed || options.getProjectSession?.() !== ownerProject)) ||
        (getBootedGame() !== game && !ownerProject)
      )
        throw new Error("The game changed while applying AI settings. Try again.");
      // Settings saved while the Agent opens apply to that opening; once it closes, another
      // Save applies them directly.
      if (opening && (!state.powerUp.open || opening.owner.opening !== openingGeneration))
        throw new Error("The Agent closed before the settings applied. Save again.");
    }
    requireConfigOwner();
    // Work in progress keeps the game and its saves to itself, so only the settings are saved.
    if (
      (session?.task.snapshot().status ?? "idle") !== "idle" ||
      state.powerUp.busy ||
      conversationAgent?.busy
    ) {
      if (session) session.changeSettings(config, commit, keyRemoved);
      else commit?.();
      return;
    }

    // Opening the Agent can still be saving its first catalog chat.
    // Settle that owned fork before capturing the game a new session loads.
    const project = options.getProjectSession?.();
    if (project) {
      await project.flush();
      if (options.getProjectSession?.() !== project || project.closed)
        throw new Error("The game changed while applying AI settings. Try again.");
    }
    requireConfigOwner();
    const current = session;
    let replacement: AgentSession;
    if (current) {
      replacement = current.reconfigure(config);
    } else {
      const game = getBootedGame();
      if (!game) {
        commit?.();
        return;
      }
      replacement = await createGameSession(game, config);
      requireConfigOwner();
      if (getBootedGame() !== game || session)
        throw new Error("The game changed while applying AI settings. Try again.");
    }

    // Storage and shared configuration commit synchronously after acceptance.
    // A refused write leaves the current runtime and session in place.
    commit?.();
    if (!current) attachSessionRuntime(replacement, getBootedGame()!);
    session = replacement;
    state.agentTask = replacement.task.snapshot();
    if (!options.getProjectSession?.()) state.powerUp.messages = replacement.getMessages();
    state.powerUp.needsConfig = !replacement.isConfigured();
    state.powerUp.error = "";

    const savedGame = getBootedGame();
    if (!savedGame) return;
    try {
      if (!(await saveConversationRecord(savedGame, replacement)))
        logAgent("error", "Browser storage could not save the updated AI session.");
    } catch (error) {
      if (error instanceof ResourceCommitError && error.code === "stale") {
        // The settings apply; the newer save is left as it is.
        state.powerUp.error = error.message;
        state.powerUp.offerReload = true;
      } else logAgent("error", "Browser storage could not save the updated AI session.");
    }
  }

  /** Close the bubble without asking for anything; the world resumes untouched. */
  function closePowerUp(): void {
    state.powerUp.open = false;
    if (powerUpOpening) {
      openingGeneration++;
      powerUpOpening = null;
      state.powerUp.busy = false;
      state.powerUp.opening = false;
    }
    resumeEngine("powerUp");
  }

  /**
   * The durable half of an AI turn: `files` and the session describing them
   * as one project snapshot — over the record this game runs (an authoring
   * write: storage must still hold the game's revision and this tab's
   * authoring content), or as a new remix for an installed edition or a
   * changed catalog entry. Returns the booted game that owns the record now:
   * this one, or its remix, still at the revision the running game
   * confirmed. The caller moves it on once the running game holds `files`.
   * `finishedRoom` is the state of a room that the live session adopts only
   * once this save landed.
   */
  async function saveTurn(
    game: BootedGame,
    author: AgentSession,
    files: Record<string, Uint8Array>,
    finishedRoom?: AgentSession["state"],
  ): Promise<BootedGame> {
    await getAutosaveWrite();
    if (getBootedGame() !== game) throw new Error("The game changed while saving the remix.");
    const context = author.getProviderContext();
    const words = files["WORDS.TOK"]
      ? parseWordsTok(files["WORDS.TOK"]).map(({ word, id }) => [word, id] as [string, number])
      : game.words;
    const authoringState = author.getAuthoringState(finishedRoom);
    const writtenRev = worldRevision((finishedRoom ?? author.state).authoring.world);
    const base: SavedBase = { authoring: true, conversation: true, message: STALE_TURN_MESSAGE };
    // A write landing since boot (a commit whose install never arrived,
    // another tab) is newer than these files: refuse rather than overwrite
    // it, and let the write below stay conditional on this read.
    const saved = game.installed ? null : await requireSaved(game, base);
    const original = saved?.data ?? null;
    const revision = await gameRevision(files);
    const unavailable = new Error(
      finishedRoom
        ? ROOM_NOT_SAVED
        : "Browser storage could not save this remix. Use Settings → This game → Download… to keep it.",
    );
    const catalogChanged =
      original?.library?.source === "catalog" && original.library.revision !== revision;
    let owner = game;
    if (game.installed || catalogChanged) {
      const remixProjectId = requireProjectId(`remix-${crypto.randomUUID()}`);
      // The parent is the original's own identity: a stored body's id, or
      // the bound target's logical project — an installed edition's minted
      // or folder id — never a physical locator or a shared hash/alias
      // spelling. When none resolves there is no parent identity to record.
      const parentProject =
        original?.projectId ?? game.progressTarget?.identity.project ?? game.projectId ?? undefined;
      const data: Omit<CachedGameData, "projectId" | "authoredAt"> = {
        title: `${original?.title ?? game.title} Remix`,
        authoringConventions: original?.authoringConventions,
        library: {
          ...original?.library,
          version: 1,
          revision,
          source: "remix",
          catalog: undefined,
          preview: undefined,
          parent: parentProject
            ? {
                project: parentProject,
                revision: original?.library?.revision ?? game.revision,
              }
            : undefined,
          validation: {
            status: "unverified",
            message: "Remixed resources. Check the opening to create a new preview.",
          },
        },
        files,
        words,
        ...context,
        transcript: author.getTranscript(),
        sessionId: author.getSessionId(),
        authoringState,
        imported: true,
        roomGeneration: false,
      };
      const historyLifetime = await saveAuthoredGameWithLifetime(remixProjectId, data);
      if (historyLifetime === null) throw unavailable;
      // The durable remix exists either way, but a boot or session that
      // superseded this one owns the slot now: this turn's owner and its
      // remix callback must never install into the newer game.
      if (getBootedGame() !== game || session !== author)
        throw new Error("The game changed while saving the remix.");
      // Installed progress remains independent; a catalog checkpoint moves
      // only after the remix has stored its own continuation.
      // The remix runs on in the same worker, on the bytes it confirmed.
      owner = {
        installed: false,
        projectId: remixProjectId,
        historyLifetime,
        alias: game.alias,
        title: data.title,
        revision: game.revision,
        files: game.files,
        words: game.words,
        authoredGame: { ...data, projectId: remixProjectId, authoredAt: new Date().toISOString() },
      };
      // The saved body's own epoch and the committed revision bind the
      // owner's physical progress before it is installed or announced.
      owner.progressTarget =
        projectProgressTarget(remixProjectId, revision, historyLifetime) ?? undefined;
      setBootedGame(owner);
      onRemixCreated?.(remixProjectId);
      advanceConversation(owner, owner.authoredGame);
    } else {
      const transcript = author.getTranscript();
      const sessionId = author.getSessionId();
      const backgroundChats = author.getBackgroundChats();
      const writeConversation = (generation: number) =>
        updateGameConversation(
          game.projectId!,
          transcript,
          sessionId,
          authoringState,
          context.provider,
          context.model,
          files,
          generation,
          backgroundChats,
        );
      let target = saved!;
      let stored = await writeConversation(target.generation);
      if (!stored) {
        // A write that won the race since the gate either moved the base
        // (refusing as stale) or kept the same base at a newer generation.
        const latest = await requireSaved(game, base);
        if (latest.generation !== target.generation) {
          target = latest;
          stored = await writeConversation(target.generation);
          if (!stored) await requireSaved(game, base);
        }
        if (!stored) throw unavailable;
      }
      advanceConversation(
        owner,
        applyConversationSnapshot(target.data, {
          provider: context.provider,
          model: context.model,
          transcript,
          sessionId,
          chat: authoringState["chat"],
          backgroundChats,
        }),
      );
    }
    advanceAuthoring(owner, authoringState);
    reportPlanSaved(writtenRev);
    return owner;
  }

  /**
   * Put a finished room into the open project. A failure changes nothing, so the room can wait.
   * The returned step follows once the room is in: the session goes on from the project as it is
   * now, and the room's conversation is saved.
   */
  async function submitRoom(
    game: BootedGame,
    author: AgentSession,
    { project, base, state: made, changes }: ProjectRoom,
    how: { readonly atDoor: boolean; readonly checkOnly?: boolean },
  ): Promise<() => Promise<void>> {
    const { refreshProjectAgent, submitAgentState } = await import("../agent/projectTurn.ts");
    const tasks = author.getBackgroundChats();
    const task = tasks.at(-1);
    const messageId = task ? `${task.id}-result` : undefined;
    const existingCommits = new Set(project.history.capture().commits.map((commit) => commit.id));
    const outcome = await submitAgentState({
      session: project,
      base,
      state: made,
      profileId: made.profile.id,
      label: task?.title ?? "Updated game",
      room: { changes, ...how },
      ...(task ? { chatId: task.id, messageId: messageId! } : {}),
    });
    if (outcome && !["committed", "unchanged", "restartRequired"].includes(outcome.status))
      throw new Error("The agent change could not be applied. Retry the task.");
    return async () => {
      projectTurnBases.set(
        game,
        refreshProjectAgent(project, author.state, author.state.profile.id),
      );
      state.worldTick++;
      if (task) {
        const own = project.history
          .capture()
          .commits.find(
            (commit) =>
              !existingCommits.has(commit.id) &&
              commit.chatId === task.id &&
              commit.messageId === messageId,
          );
        task.messages.push({
          id: messageId!,
          role: "assistant",
          text: withFinishReport(made.finishTestsStatus, made.finishTestsNotes, task.title, "\n"),
          ...(own?.parent ? { beforeCommit: own.parent, commit: own.id } : {}),
        });
        await project.saveChats(appendAgentTasks({ chats: project.chats() }, tasks));
      }
      await project.flush();
      reportPlanSaved(planRevisionOf(author));
    };
  }

  async function persistRemix(
    game: BootedGame,
    author: AgentSession,
    files: Record<string, Uint8Array>,
  ): Promise<void> {
    const project = options.getProjectSession?.();
    if (project && !game.installed) {
      await project.flush();
      if (project.saveStatus().state !== "saved") throw new Error(project.saveStatus().message);
      return;
    }
    const owner = await saveTurn(game, author, files);
    await updateBootedResources(owner, files);
    // The bound target stays the same address across the revision move;
    // the rebind keeps its identity at the committed revision.
    bindProgressTarget(owner);
  }

  /** The running game an install of `owner`'s saved files goes to, as it stands now. */
  function runningGame(owner: BootedGame, author: AgentSession): RunningGame {
    const worker = getWorker();
    return {
      game: owner,
      worker,
      awaitPatched: options.awaitPatched,
      query,
      current: () => getBootedGame() === owner && getWorker() === worker && continues(author),
    };
  }

  /**
   * Send the player's request to the game's Agent conversation, with the reference art they
   * attached to it.
   */
  async function submitPowerUp(
    instruction: string,
    referenceIds?: readonly string[],
  ): Promise<void> {
    const mode = options.getConversationMode?.() ?? "play";
    const profileId =
      state.profile && Object.hasOwn(PROFILES, state.profile)
        ? (state.profile as ProfileId)
        : undefined;
    const booted = getBootedGame();
    const agent = await getConversationAgent();
    if (!agent || getBootedGame() !== booted) return;
    agent.requirePick();
    const selectedIds =
      referenceIds ??
      pendingReferences
        .filter((reference) => reference.project === booted?.projectId)
        .map((reference) => reference.id);
    const runtime = getAgentRuntime();
    // A request left behind with its game says nothing in the next one.
    const generation = requestGeneration;
    const current = () => generation === requestGeneration;
    const update = () => {
      if (!current()) return;
      state.powerUp.busy = agent.busy;
      state.agentTask = agent.task;
    };
    const off = agent.subscribe(update);
    activeAskAgent = agent;
    state.powerUp.error = "";
    try {
      await agent.submit({
        instruction,
        mode,
        ...(profileId ? { profileId } : {}),
        context: `Current room ${state.powerUp.room}`,
        runtime: () => ({
          ...runtime,
          referenceArt: async () => runtime.referenceArt?.(selectedIds),
        }),
      });
      for (const id of selectedIds) removePendingReference(id);
    } catch (cause) {
      // A task that waits says why on its own card.
      if (current() && agent.task?.status !== "paused")
        state.powerUp.error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      update();
      off();
      if (current()) activeAskAgent = null;
    }
  }

  function stopRoomGeneration(): void {
    cancelRoomAuthoring?.();
    cancelAnsweredRoom();
    roomDelivery?.reject(new Error("the room answer was cancelled"));
    roomDelivery = null;
    session?.task.cancel();
    recoverRoom?.(false);
    recoverRoom = null;
    state.roomGeneration = null;
  }

  function cancelAnsweredRoom(): void {
    publishAnsweredRoom = null;
    if (answeredRoomTurn) roomActive.value = false;
    answeredRoomTurn = null;
  }

  function retryRoomGeneration(): void {
    recoverRoom?.(true);
    recoverRoom = null;
  }

  function showRoomGeneration(room: number): RoomGenerationUiState {
    const feedStartSeq = (state.agentLog.at(-1)?.seq ?? 0) + 1;
    state.roomGeneration = { room, busy: true, error: "", feedStartSeq };
    return state.roomGeneration;
  }

  /**
   * Run `land` until it succeeds. A failure waits on the room's card: Retry runs `land` again, so
   * it repeats only what is not done yet, and Discard gives the room up.
   */
  async function untilRoomLands<T>(
    progress: RoomGenerationUiState,
    owned: () => boolean,
    land: () => Promise<T>,
  ): Promise<T | undefined> {
    while (owned()) {
      progress.busy = true;
      progress.error = "";
      progress.failure = undefined;
      try {
        return await land();
      } catch (error) {
        if (!owned()) return undefined;
        if (error instanceof ResourceCommitError && error.code === "stale")
          state.powerUp.offerReload = true;
        progress.busy = false;
        progress.failure = error instanceof ProviderRequestError ? error.kind : undefined;
        progress.error =
          error instanceof WorkerQueryTimeoutError
            ? GAME_SILENT
            : (error instanceof Error ? error.message : String(error)).replace(/^\d{3}\s+/, "");
        const retry = await new Promise<boolean>((resolve) => {
          recoverRoom = resolve;
        });
        if (!retry) return undefined;
      }
    }
    return undefined;
  }

  async function handleRoomAuthoring(
    req: RoomAuthoringRequest,
    agent: AgentHandler,
    sendDirection: (dir: number) => void,
    projectOwner?: RoomProjectOwner,
  ): Promise<string> {
    if (req.signal?.aborted) return "";
    if (roomActive.value || state.powerUp.busy)
      throw new Error("Wait for the current agent task to finish.");
    roomActive.value = true;
    const roomTurn = {};
    const progress = showRoomGeneration(Number(req.context["room"]));
    const cancelled = Promise.withResolvers<null>();
    const game = getBootedGame();
    const worker = getWorker();
    const running = () => current() && getBootedGame() === game && getWorker() === worker;
    const owner = projectOwner ?? {
      session: options.getProjectSession?.() ?? null,
      current: (project: ProjectSession | null) =>
        project === (options.getProjectSession?.() ?? null),
    };
    function current() {
      return cancelRoomAuthoring === cancel && !req.signal?.aborted;
    }
    function finish() {
      cancelled.resolve(null);
      req.signal?.removeEventListener("abort", cancel);
      if (cancelRoomAuthoring === cancel) {
        cancelRoomAuthoring = null;
        roomActive.value = false;
        recoverRoom = null;
      }
    }
    function cancel() {
      if (cancelRoomAuthoring === cancel) {
        cancelAnsweredRoom();
        session?.task.cancel();
        recoverRoom?.(false);
        state.roomGeneration = null;
      }
      finish();
    }
    cancelRoomAuthoring = cancel;
    req.signal?.addEventListener("abort", cancel, { once: true });
    let answered = false;
    try {
      const captured = owner.session;
      let project: ProjectSession | null;
      try {
        project =
          typeof captured === "function"
            ? await Promise.race([captured(), cancelled.promise])
            : captured;
      } catch (error) {
        if (running()) {
          const message = "Could not open the editor for this room. Reload the game and try again.";
          logAgent("error", String(error));
          state.powerUp.error = message;
          state.powerUp.offerReload = true;
          owner.openingFailed?.(message);
        }
        return "";
      }
      const owned = () =>
        running() &&
        !project?.closed &&
        (project !== null || captured === null) &&
        owner.current(project);
      let saveRoom: (() => Promise<string>) | undefined;
      const result = await untilRoomLands(progress, owned, async () => {
        if (!saveRoom) {
          const made = await attemptRoomAuthoring(
            req,
            agent,
            sendDirection,
            { token: roomTurn, current: owned, finish, confirming: owner.confirming, progress },
            project,
          );
          if (typeof made === "string") return made;
          saveRoom = made;
        }
        return saveRoom();
      });
      if (!result || !owned()) return "";
      progress.busy = false;
      answered = true;
      return result;
    } finally {
      if (!answered) {
        if (state.roomGeneration === progress) state.roomGeneration = null;
        if (answeredRoomTurn === roomTurn) cancelAnsweredRoom();
      }
      if (answeredRoomTurn !== roomTurn) {
        finish();
      }
    }
  }

  /**
   * The running game has this room and the open project does not yet: one more try by itself, then
   * the card. A room that never lands stays in the running game until it opens again, which is said.
   */
  async function keepAnsweredRoom<T>(
    progress: RoomGenerationUiState,
    owned: () => boolean,
    land: () => Promise<T>,
  ): Promise<T | undefined> {
    const [game, worker] = [getBootedGame(), getWorker()];
    state.roomGeneration = progress;
    pauseEngine("roomAnswer");
    try {
      const landed = await untilRoomLands(progress, owned, land);
      if (!landed && getBootedGame() === game && getWorker() === worker)
        state.entryProblem = ROOM_ONLY_PLAYS;
      return landed;
    } finally {
      resumeEngine("roomAnswer");
      if (state.roomGeneration === progress) state.roomGeneration = null;
    }
  }

  async function attemptRoomAuthoring(
    req: LlmRequest,
    agent: AgentHandler,
    sendDirection: (dir: number) => void,
    turn: {
      readonly token: object;
      current(): boolean;
      finish(): void;
      confirming: RoomProjectOwner["confirming"];
      readonly progress: RoomGenerationUiState;
    },
    projectRoom: ProjectSession | null,
  ): Promise<string | (() => Promise<string>)> {
    if (state.powerUp.busy) throw new Error("Wait for the current agent task to finish.");
    const game = getBootedGame();
    takeSavedSettings();
    let author = getSession();
    const current = () => turn.current() && continues(author);
    // A game that writes its rooms creates its session on the first one;
    // the session (and the authoring stack it loads) comes up under the
    // room progress below.
    let sessionConfig: LlmConfig | null = null;
    if (!author && game && !game.installed && game.projectId) {
      const meta = getCachedGameMeta(game.projectId);
      if (meta?.roomGeneration && configForGame && getLlmConfig) {
        const config = configForGame(game.projectId, getLlmConfig());
        if (config.provider === "stub" || Boolean(config.apiKey.trim())) sessionConfig = config;
      }
    }
    if (!author && !sessionConfig) {
      state.powerUp.needsConfig = true;
      throw new Error("The next room could not be created. Connect your model and try again.");
    }
    sendDirection(0);
    // Map-pinned intent travels with the request: the room prompt carries it
    // and the request log shows what the player asked for.
    const notes = getRoomNotes?.(Number(req.context["room"])) ?? [];
    const gameNotes = game?.authoredGame?.workspace
      ? readProjectWorkspace(game.authoredGame.workspace)["notes"]
      : undefined;
    req.context = {
      ...req.context,
      ...(notes.length ? { playerNotes: notes } : {}),
      ...(typeof gameNotes === "string" ? { gameNotes } : {}),
    };
    if (!author) {
      author = await createGameSession(game!, sessionConfig!);
      if (!turn.current()) return "";
      attachSessionRuntime(author, game!);
      setSession(author);
    }
    if (!current()) return "";
    const completed = author;
    const tools = projectRoom ? await import("../agent/projectTurn.ts") : null;
    const sessionState = game?.projectId ? await import("../agent/sessionState.ts") : null;
    if (!current()) return "";
    const prepared = projectRoom ? await refreshProjectTask(projectRoom, completed) : undefined;
    if (!current()) return "";
    // The game takes the room beside the bytes it has, and a project with others could not save it.
    if (prepared && prepared.lastAdmissibleBuild!.identity.revision !== game?.revision)
      throw new Error(
        "The game does not have your last change yet. Undo it and Retry, or discard.",
      );
    const turnBase = turnBaseGuard(game, prepared);
    let previous: AgentSession["state"] | undefined;
    async function beforeAdopt() {
      if (!current()) throw new Error("This room request was cancelled.");
      // An open project takes the room beside newer changes, and saved its own at the start.
      if (!projectRoom) await turnBase();
      if (!current()) throw new Error("This room request was cancelled.");
      previous = sessionState?.forkAgentState(completed.state);
    }
    // Check the stored base before spending and again before adopting the room.
    if (projectRoom) await turnBase();
    await beforeAdopt();
    if (!current()) return "";
    let staged = completed.state;
    const result = await agent.handle(req, beforeAdopt);
    if (result && previous && session === completed) {
      // Keep the generated room out of the live session while its save is pending.
      staged = { ...completed.state };
      Object.assign(completed.state, previous);
    }
    if (!current()) return "";
    if (!result)
      throw new Error("The next room could not be created. Connect your model and try again.");
    if (!game?.projectId || !sessionState) return result;
    const priorWorld = worldRevision(completed.state.authoring.world);
    if (projectRoom && prepared && tools) {
      const { profile } = staged;
      const allowMissing = projectRoom.allowMissingRooms;
      const changes = tools.validateAgentState(prepared, staged, profile.id, allowMissing);
      const room = { project: projectRoom, base: prepared, state: staged, changes };
      return async () => {
        // The game gets its answer only when the project can take the room as it is now.
        await submitRoom(game, completed, room, { atDoor: true, checkOnly: true });
        if (!current()) return "";
        const roomTurn = turn.token;
        answeredRoomTurn = roomTurn;
        const canPublish = () => answeredRoomTurn === roomTurn && current();
        publishAnsweredRoom = async () => {
          try {
            if (!canPublish()) return;
            const land = () => submitRoom(game, completed, room, { atDoor: true });
            const finish = await land().catch(() =>
              keepAnsweredRoom(turn.progress, canPublish, land),
            );
            if (!finish) return;
            await finish().catch((error) => {
              if (projectRoom.saveStatus().state !== "failed") throw error;
            });
            if (!canPublish()) return;
            postSessionSnapshot(completed);
            // A parked entry window may not advance another cycle. Capture
            // again after publication so its image names the saved revision.
            if (getBootedGame() === game && projectRoom.saveStatus().state === "saved")
              await flushAutosave();
          } finally {
            turn.finish();
            if (answeredRoomTurn === roomTurn) {
              answeredRoomTurn = null;
              roomActive.value = false;
            }
          }
        };
        return result;
      };
    }

    const running = runningGame(game, completed);
    const writtenRev = worldRevision(staged.authoring.world);
    const saved: SavedFiles = { files: Object.fromEntries(staged.getFiles()) };
    const authoringState = completed.getAuthoringState(staged);
    const { provider, model } = completed.getProviderContext();
    const transcript = completed.getTranscript();
    const sessionId = completed.getSessionId();
    const backgroundChats = completed.getBackgroundChats();
    const base: SavedBase = { authoring: true, conversation: true, message: STALE_TURN_MESSAGE };
    return async () => {
      if (!current()) return "";
      let written: SavedProject | undefined;
      const stored = await writeOverSaved(game, base, (snapshot) => {
        if (!current()) return Promise.resolve(false);
        written = snapshot;
        return updateGameConversation(
          game.projectId!,
          transcript,
          sessionId,
          authoringState,
          provider,
          model,
          saved.files,
          snapshot.generation,
          backgroundChats,
          { expectedLifetime: snapshot.lifetime, current },
        );
      });
      if (!current()) {
        // Stop may arrive after IndexedDB accepted the write but before the room answer.
        if (
          stored &&
          markBehindStorage(game) &&
          getBootedGame() === game &&
          getWorker() === running.worker
        )
          onBehindStorage?.();
        return "";
      }
      if (!stored) throw new Error(ROOM_NOT_SAVED);
      sessionState.adoptTurnState(completed.state, staged, priorWorld);
      advanceAuthoring(game, authoringState);
      advanceConversation(
        game,
        applyConversationSnapshot(written?.data, {
          provider,
          model,
          transcript,
          sessionId,
          chat: authoringState["chat"],
          backgroundChats,
        }),
      );
      reportPlanSaved(writtenRev);
      const confirmation = confirmRoom(running, saved, req);
      turn.confirming?.(confirmation);
      return result;
    };
  }

  /**
   * Extend the running game from the world map: author one planned room
   * through the same room turn just-in-time authoring uses, then apply the
   * response the way the worker's room path would — validate against the
   * live container, patch the running game, persist the project snapshot.
   * The build holds its own pause: closing the map mid-build must not let
   * play resume into a room whose authoring turn is still in flight.
   */
  async function buildRoomFromMap(
    room: number,
    from: number,
    notes: string[],
    exitName?: string,
  ): Promise<void> {
    const game = getBootedGame();
    if (!game || game.installed || !game.projectId)
      throw new Error("Building from the map extends a game authored here.");
    // A room at the door has the card, and the game waits for it.
    if (roomActive.value || state.powerUp.busy)
      throw new Error("Wait for the current agent task to finish.");
    mapBuildActive.value = true;
    pauseEngine("mapBuild");
    const progress = showRoomGeneration(room);
    const discarded = () => state.roomGeneration !== progress;
    try {
      const config =
        configForGame && getLlmConfig ? configForGame(game.projectId, getLlmConfig()) : null;
      if (!config || (config.provider !== "stub" && !config.apiKey.trim()))
        throw new Error("Connect your AI provider to build a room from the map.");
      const author = await getOrCreateSession(game, config);
      attachSessionRuntime(author, game);
      const project = options.getProjectSession?.();
      const base = project ? await refreshProjectTask(project, author) : undefined;
      // The same stored-project gate a remix turn commits through: refuse
      // before the turn spends, and again before its staged room lands.
      // The first save of a built-in game makes a copy, which goes on as another game.
      const turnBase = turnBaseGuard(base && !discarded() ? getBootedGame() : game, base);
      await turnBase();
      const { adoptTurnState, forkAgentState } = await import("../agent/sessionState.ts");
      if (discarded()) return;
      let previous: AgentSession["state"] | undefined;
      logAgent("request", `[Map build] room ${room} from room ${from}`, { room, from, notes });
      const response = await author.handle(
        {
          op: "room",
          context: {
            room,
            from,
            state: await query("state"),
            objects: await query("objects"),
            ...(notes.length ? { playerNotes: notes } : {}),
            ...(game.authoredGame?.workspace
              ? { gameNotes: readProjectWorkspace(game.authoredGame.workspace)["notes"] }
              : {}),
            ...(exitName ? { plannedExit: exitName } : {}),
          },
        },
        async () => {
          // An open project takes the room beside newer changes, and saved its own at the start.
          if (!base) await turnBase();
          previous = forkAgentState(author.state);
        },
      );
      if (!response) throw new Error(`Room ${room} could not be created.`);
      // The finished room lives only here until it is saved, or is in the open project.
      const staged = { ...author.state };
      if (previous) Object.assign(author.state, previous);
      const priorWorld = worldRevision(author.state.authoring.world);
      const files = base
        ? Object.fromEntries(base.lastAdmissibleBuild!.files())
        : await untilRoomLands(
            progress,
            () => !discarded(),
            async () => {
              const read = await query("exportFiles").catch(() => null);
              if (!read && getBootedGame() === game) throw new Error(GAME_SILENT);
              return read;
            },
          );
      if (!files || (!base && getBootedGame() !== game))
        throw new Error("The game changed while the room was being authored.");
      const container = openContainer(new Map(Object.entries(files)), {
        profile: author.state.profile,
      });
      const dictionary = new Map(
        parseWordsTok(files["WORDS.TOK"] ?? new Uint8Array()).map(
          (entry) => [entry.word, entry.id] as [string, number],
        ),
      );
      // The same gate the worker's suspended path applies: the whole staged
      // set is validated before anything lands — dictionary may only grow,
      // rewrites of other rooms' resources commit or fail as one transaction,
      // and the room needs logic plus picture.
      const { prepareRoomPatch } = await loadAuthoring();
      const compiled = prepareRoomPatch(
        container,
        room,
        response,
        dictionary,
        author.state.profile,
      );
      if (project && base) {
        const { validateAgentState } = await import("../agent/projectTurn.ts");
        const { profile } = staged;
        const changes = validateAgentState(base, staged, profile.id, project.allowMissingRooms);
        const finished = { project, base, state: staged, changes };
        // The project's own admission brings the running game along.
        const finish = await untilRoomLands(
          progress,
          () => !discarded(),
          () => submitRoom(game, author, finished, { atDoor: false }),
        );
        if (!finish) return;
        await finish();
        postSessionSnapshot(author);
        return;
      }
      const words =
        compiled.words && buildWordsTok(compiled.words.map(([word, id]) => ({ word, id })));
      const metadataFiles = {
        ...(words ? { "WORDS.TOK": words } : {}),
        ...(compiled.objects ? { OBJECT: compiled.objects } : {}),
      };
      // Storage is the source of truth: the committed file set is computed
      // with the same container code the worker's patch handler runs, so the
      // durable write runs first — a refused save installs nothing.
      if (words) container.putFile("WORDS.TOK", words);
      if (compiled.objects) container.putFile("OBJECT", compiled.objects);
      if (compiled.tests) container.putFile("TESTS.JSON", compiled.tests);
      for (const res of compiled.resources) container.putResource(res.kind, res.num, res.payload);
      const saved: SavedFiles = { files: Object.fromEntries(container.files) };
      const owner = await untilRoomLands(
        progress,
        () => !discarded(),
        () => saveTurn(game, author, saved.files, staged),
      );
      if (!owner) return;
      adoptTurnState(author.state, staged, priorWorld);
      await installSaved(
        runningGame(owner, author),
        saved,
        { resources: compiled.resources, metadata: metadataFiles },
        `Room ${room}`,
      );
      bindProgressTarget(owner);
      postSessionSnapshot(author);
    } catch (cause) {
      if (!discarded()) throw cause;
    } finally {
      if (!discarded()) state.roomGeneration = null;
      mapBuildActive.value = false;
      resumeEngine("mapBuild");
    }
  }

  /**
   * A room written mid-play reaches the running game as the worker's own
   * answer to its request, posted once this turn returns. The booted game
   * follows the saved room only when the running game confirms it holds it
   * (confirmSaved); a declined or lost answer leaves the game behind storage
   * and says so, since no panel waits for it by then.
   */
  function confirmRoom(
    running: RunningGame,
    saved: SavedFiles,
    req: RoomAuthoringRequest,
  ): Promise<string | undefined> {
    const delivery = Promise.withResolvers<void>();
    roomDelivery = delivery;
    const cancel = () => delivery.reject(new Error("the room answer was cancelled"));
    req.signal?.addEventListener("abort", cancel, { once: true });
    return confirmSaved(running, saved, delivery.promise, `Room ${Number(req.context["room"])}`)
      .then(() => {
        bindProgressTarget(running.game);
        return running.game.revision;
      })
      .catch((error: unknown) => {
        if (running.current()) {
          logAgent("error", error instanceof Error ? error.message : String(error));
          onBehindStorage?.();
        }
        return undefined;
      })
      .finally(() => {
        req.signal?.removeEventListener("abort", cancel);
        if (roomDelivery === delivery) roomDelivery = null;
      });
  }

  function roomAnswered(): void {
    const publish = publishAnsweredRoom;
    publishAnsweredRoom = null;
    if (publish)
      void publish().catch((error) => {
        if (options.getProjectSession?.()?.saveStatus().state !== "failed")
          logAgent("error", error instanceof Error ? error.message : String(error));
      });
    roomDelivery?.resolve();
    roomDelivery = null;
    postSessionSnapshot();
  }

  /** A write landed: record the revision it carried — captured before the
   *  persist, since the world can move while the write is in flight. */
  function reportPlanSaved(rev: string): void {
    if (rev) state.planDurableRev = rev;
  }

  /** The revision of the authoring state as it stands this tick. */
  function planRevisionOf(author: AgentSession): string {
    return worldRevision(author.state.authoring.world);
  }

  /** The plan in the project. A game without one has an empty plan. */
  const planOf = (snapshot: ProjectSnapshot) =>
    String(snapshot.read("world")?.content ?? JSON.stringify(createAuthoringState().world));

  /** The map's plan is the project's: what the Agent, an editor or Undo changed shows there too. */
  function followPlan(): void {
    const project = options.getProjectSession?.();
    if (!session || !project || planSaves || session.task.snapshot().status !== "idle") return;
    const world = readWorld(planOf(project.model.capture()));
    const rev = worldRevision(world);
    if (rev === planRevisionOf(session)) return;
    session.state.authoring = { ...session.state.authoring, world };
    reportPlanSaved(rev);
  }
  watch(() => state.worldTick, followPlan, { flush: "sync" });

  /**
   * Store the session's authoring state — plan edits the map committed.
   * The boolean is the durable outcome the map's dirty tracking needs:
   * false for a refused write and for a game with no project to write to
   * (installed/imported), so a newer edit is never labeled saved.
   */
  async function persistSessionState(before?: WorldPlan): Promise<boolean> {
    const game = getBootedGame();
    const author = session;
    if (!game || game.installed || !game.projectId || !author) return false;
    const writtenRev = planRevisionOf(author);
    const project = options.getProjectSession?.();
    const world = JSON.stringify(author.state.authoring.world);
    const typed = before && JSON.stringify(before);
    const saving = project
      ? planSaveTail.then(async () => {
          if (options.getProjectSession?.() !== project || session !== author) return false;
          const submit = () => {
            const base = project.model.capture();
            const { content, overlap } = mergePart({
              key: "world",
              base: partBaseOf(typed),
              typed,
              theirs: planOf(base),
              mine: world,
              saved: true,
            });
            if (overlap)
              throw new Error("The plan changed while you were editing. Make your change again.");
            return project.submit({
              proposal: project.model.propose(base, "Updated plan", [{ key: "world", content }]),
              label: "Updated plan",
              origin: "guided",
              author: "creator",
            });
          };
          // Another change can land in the same moment.
          if (typed !== undefined)
            await submit().catch((error: unknown) => {
              if (error instanceof StaleProposalError) return submit();
              throw error;
            });
          try {
            await project.flush();
          } catch (error) {
            if (project.saveStatus().state === "failed") return false;
            throw error;
          }
          return project.saveStatus().state === "saved";
        })
      : saveSessionRecord(game, author);
    if (project) {
      planSaves++;
      planSaveTail = saving.then(
        () => void planSaves--,
        () => {
          planSaves--;
          // The map shows the plan of the game again, without the edit that could not go in.
          state.worldTick++;
        },
      );
      await planSaveTail;
    }
    const saved = await saving;
    if (!saved) logAgent("error", "Browser storage could not save the updated world plan.");
    else reportPlanSaved(writtenRev);
    // The committed world plan is a tape checkpoint too: a Resume here
    // adoption installs the snapshot that belongs to the adopted bytes.
    postSessionSnapshot();
    return saved;
  }

  /**
   * The session's authoring state lands on the tape as an `authoring`
   * cause. Posted after every commit — the baseline at attach, each remix
   * patch, each room answer, each world-plan commit — so the tape always
   * names the state a take should restore. A no-op while no segment is
   * live; the adoption fallback (same-revision carry) covers that gap.
   */
  function postSessionSnapshot(author: AgentSession | null = session): void {
    if (!author) return;
    // The world may have moved — plan surfaces re-read it even when no
    // resource changed (a plan-only update_plan produces no patch).
    state.worldTick++;
    getWorker()?.postMessage({
      type: "authoring",
      snapshot: author.snapshotAuthoring(),
    } satisfies WorkerInbound);
  }

  /**
   * The session leg of a history adoption, run after the worker acked: the
   * session rebuilds its state on the adopted boot (the tape's checkpoint,
   * the kept record's snapshot, or a same-revision carry), the booted game
   * and stored project follow to the same revision. A throw leaves the
   * session's adoption hold set — the next successful adoption releases it.
   */
  async function adoptSessionState(
    game: BootedGame,
    boot: HistoryBoot,
    snapshot: unknown,
  ): Promise<void> {
    const files: Record<string, Uint8Array> = {};
    for (const [name, data] of Object.entries(boot.files)) files[name] = base64ToBytes(data);
    const words = boot.dictionary;
    const author = getBootedGame() === game ? session : null;
    if (author) {
      // The bytes must equal the revision the worker reported adopting —
      // a mismatched install throws before touching the session.
      author.adoptAuthoredData(files, words, snapshot, boot.resourceSet);
      if (!game.installed && game.projectId) {
        const writtenRev = planRevisionOf(author);
        // Over the record this game booted on only: a newer save refuses
        // as stale and the adoption hold stays until a reload.
        const saved = await saveSessionRecord(game, author, files);
        if (saved) reportPlanSaved(writtenRev);
        else logAgent("error", "Browser storage could not save the adopted session state.");
      }
    } else if (getBootedGame() === game && !game.installed && game.projectId) {
      // No session: the adopted files alone follow, over the same revision.
      const saved = await writeOverSaved(
        game,
        { authoring: false, message: STALE_SAVE_MESSAGE },
        ({ generation }) => updateAuthoredGameFiles(game.projectId!, files, generation),
      );
      if (!saved) logAgent("error", "Browser storage could not save the adopted game.");
    }
    await updateBootedResources(game, files, words);
    // Both legs landed: the session describes the bytes the worker runs.
    author?.releaseAdoption();
    state.worldTick++;
  }

  function assembleExportData(
    data: CachedGameData,
    game: BootedGame,
    session: AgentSession | null,
    files: Record<string, Uint8Array>,
  ): CachedGameData {
    const project = options.getProjectSession?.();
    if (project && !game.installed) {
      files = { ...files };
      delete files["TESTS.JSON"];
      const tests = project.model.capture().read("tests")?.content;
      if (tests !== undefined)
        files["TESTS.JSON"] =
          typeof tests === "string" ? new TextEncoder().encode(tests) : tests.slice();
    }
    return {
      ...data,
      files,
      words: game.words,
      roomGeneration: data.roomGeneration ?? false,
      conversationHistory:
        !project &&
        session &&
        data.provider !== undefined &&
        data.model !== undefined &&
        (data.provider !== session.getProviderContext().provider ||
          data.model !== session.getProviderContext().model) &&
        data.transcript?.length
          ? [
              ...(data.conversationHistory ?? []),
              { provider: data.provider, model: data.model, transcript: data.transcript },
            ]
          : data.conversationHistory,
      ...(session && !project
        ? {
            transcript: session.getTranscript(),
            authoringState: session.getAuthoringState(),
            ...session.getProviderContext(),
          }
        : {}),
    };
  }

  /**
   * The project's stored references, freshest copy — the booted game's
   * authoredGame snapshot predates any attach in this session.
   */
  async function listReferences(): Promise<StoredReference[]> {
    const game = getBootedGame();
    if (!game || game.installed || !game.projectId) return [];
    const data = await loadAuthoredGame(game.projectId);
    return data?.references ?? game.authoredGame?.references ?? [];
  }

  /**
   * The booted project's reference art for one turn, as handles; `attached`
   * names the stored records the player attached to the request.
   */
  async function projectReferenceArt(attached: readonly string[]) {
    const references = await listReferences();
    if (!references.length) return undefined;
    const { referenceSource } = await loadAuthoring();
    return referenceSource(references, attached);
  }

  function requireAuthoredBoot(): BootedGame {
    const game = getBootedGame();
    if (!game || game.installed || !game.projectId)
      throw new Error("Reference art attaches to a game authored in this browser.");
    return game;
  }

  /**
   * Mutate the stored reference list atomically. An open project session owns
   * the record, so the change rides its save queue and generation; a rejected
   * save takes the change back out before refusing. Without a session the
   * callback runs inside the serialized write against the freshest read, so a
   * concurrent attachment, removal or stage-clear in another surface or tab
   * cannot be lost.
   */
  async function writeReferences(
    game: BootedGame,
    mutate: (current: StoredReference[]) => StoredReference[] | null,
  ): Promise<void> {
    let previous: StoredReference[] = [];
    let applied: StoredReference[] | undefined;
    let overflow = false;
    const limited = (current: StoredReference[]) => {
      const next = mutate(current);
      if (next === null) return null;
      if (next.length > REFERENCE_COUNT_LIMIT) {
        overflow = true;
        return null;
      }
      previous = current;
      applied = next;
      return next;
    };
    const project = options.getProjectSession?.();
    let saved: boolean;
    if (project) {
      saved = (await project.saveReferences(limited)) !== null;
      if (saved) {
        try {
          await project.flush();
        } catch (error) {
          if (project.saveStatus().state === "conflict") throw error;
          const before = previous;
          const after = applied!;
          await project
            .saveReferences((current) => revertReferences(current, before, after))
            .catch(() => null);
          saved = false;
        }
      }
    } else saved = await updateAuthoredReferences(game.projectId!, limited);
    if (overflow)
      throw new Error(
        `This project already has ${REFERENCE_COUNT_LIMIT} references. Remove one before attaching another.`,
      );
    if (!saved || applied === undefined)
      throw new Error(
        "Browser storage could not save the reference. Try again before closing this dialog.",
      );
    if (game.authoredGame) game.authoredGame = { ...game.authoredGame, references: applied };
  }

  /** `current` without what one reference write changed from `before` to `after`. */
  function revertReferences(
    current: StoredReference[],
    before: readonly StoredReference[],
    after: readonly StoredReference[],
  ): StoredReference[] {
    const has = (list: readonly StoredReference[], id: string) => list.some((r) => r.id === id);
    const reverted = current.filter((r) => has(before, r.id) || !has(after, r.id));
    before.forEach((reference, index) => {
      if (!has(after, reference.id) && !has(reverted, reference.id))
        reverted.splice(Math.min(index, reverted.length), 0, reference);
    });
    return reverted;
  }

  async function referencesWithCapacity(): Promise<StoredReference[]> {
    const references = await listReferences();
    if (references.length >= REFERENCE_COUNT_LIMIT)
      throw new Error(
        `This project already has ${REFERENCE_COUNT_LIMIT} references. Remove one before attaching another.`,
      );
    return references;
  }

  async function attachRoomReference(
    decoded: DecodedImage,
    room: number,
    brief: string,
  ): Promise<StoredReference> {
    const game = requireAuthoredBoot();
    await referencesWithCapacity();
    const reference = roomReference(
      `ref-${crypto.randomUUID()}`,
      room,
      brief,
      { project: game.projectId!, revision: game.revision },
      decoded,
    );
    await writeReferences(game, (current) => [...current, reference]);
    pendingReferences.push({
      id: reference.id,
      project: game.projectId!,
      label: `${reference.kind === "room" ? "Room" : "View"} ${reference.target}${brief ? ` — ${brief}` : ""}`,
    });
    return reference;
  }

  async function attachCharacterReference(
    sheets: readonly { decoded: DecodedImage; facing: SheetFacing }[],
    spec: CharacterSheetSpec,
    view: number,
    brief: string,
  ): Promise<StoredReference> {
    const game = requireAuthoredBoot();
    await referencesWithCapacity();
    const reference = stageCharacterView(
      `ref-${crypto.randomUUID()}`,
      view,
      brief,
      { project: game.projectId!, revision: game.revision },
      sheets.map(({ decoded, facing }) => ({ decoded, facing })),
      spec,
      detectProfile(new Map(Object.entries(game.files)), game.authoredGame?.library?.profile),
    );
    await writeReferences(game, (current) => [...current, reference]);
    pendingReferences.push({
      id: reference.id,
      project: game.projectId!,
      label: `${reference.kind === "room" ? "Room" : "View"} ${reference.target}${brief ? ` — ${brief}` : ""}`,
    });
    return reference;
  }

  async function attachStudioReference(
    decoded: DecodedImage,
    target: { readonly kind: "room" | "view"; readonly num: number },
    brief: string,
  ): Promise<StoredReference> {
    const game = requireAuthoredBoot();
    await referencesWithCapacity();
    const id = `ref-${crypto.randomUUID()}`;
    const at = { project: game.projectId!, revision: game.revision };
    const reference =
      target.kind === "room"
        ? roomReference(id, target.num, brief, at, decoded)
        : viewReference(id, target.num, brief, at, decoded);
    await writeReferences(game, (current) => [...current, reference]);
    return reference;
  }

  async function detachReference(id: string): Promise<void> {
    const game = requireAuthoredBoot();
    await writeReferences(game, (current) => current.filter((reference) => reference.id !== id));
    removePendingReference(id);
  }

  return {
    getConversationAgent,
    prepareConversationTransfer,
    openPowerUp,
    closePowerUp,
    submitPowerUp,
    stopAgent() {
      if (activeAskAgent) activeAskAgent.stop();
      else session?.task.stop();
    },
    continueAgent(requestLimit) {
      if (activeAskAgent) void activeAskAgent.continue();
      else session?.task.resume(requestLimit);
    },
    discardAgent() {
      if (activeAskAgent) activeAskAgent.cancel();
      else session?.task.cancel();
    },
    updateAiConfig,
    persistRemix,
    getAgentRuntime,
    createGameSession,
    attachSessionRuntime,
    getOrCreateSession,
    getSession,
    setSession,
    resetSession,
    handleRoomAuthoring,
    stopRoomGeneration,
    retryRoomGeneration,
    roomAnswered,
    unsavedRoom,
    buildRoomFromMap,
    persistSessionState,
    postSessionSnapshot,
    adoptSessionState,
    assembleExportData,
    listReferences,
    attachRoomReference,
    attachCharacterReference,
    attachStudioReference,
    detachReference,
  };
}
