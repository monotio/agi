import type { PcDisplay } from "../../../src/runtime/display.ts";
import type { JoystickSample } from "../../../src/runtime/keys.ts";
import { newRunSession } from "./runState.ts";
import type { PendingSentence } from "./missedSentences.ts";
/**
 * Worker context: every piece of mutable worker state, grouped by the module
 * that owns it, plus the ports out of the worker and the cross-module
 * function table. Modules are plain functions of the context, importable
 * under Node — no `self`, `postMessage`, `window` or `document` here.
 */
import type { Engine, EngineHost } from "../../../src/runtime/engine.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import type { EngineReplayState } from "../../../src/runtime/replayState.ts";
import type { CycleClock } from "../../../src/runtime/cycleClock.ts";
import type { SoundClock } from "./soundClock.ts";
import type { FrameRing } from "./frameRing.ts";
import type { OperationRecorder } from "../../../src/agent/recordedReplay.ts";
import type { RecordedEvent } from "../authoring/gameRecording.ts";
import type {
  DebugEvent,
  GameStop,
  HostRequestOp,
  StampedTrace,
  WorkerControl,
  WorkerInbound,
  PreviewLaneIdentity,
  WorkerPresentation,
} from "./workerProtocol.ts";
import { createInput } from "./input.ts";
import { createHostRequests } from "./hostRequests.ts";
import { createReplay } from "./replay.ts";
import { createCycle } from "./cycle.ts";
import { createAutosave } from "./autosave.ts";
import { createPresentation } from "./presentation.ts";
import { createDebug } from "./debug.ts";
import type { ProjectAdmissionState } from "./projectAdmissionState.ts";
import type { HistoryProjectDocuments } from "../../../src/agent/history.ts";
import type { EdgeSide, RoomTransitionCause } from "../../../src/agent/roomMap.ts";
import { createJournal } from "./journal.ts";
import { createHistory } from "./history.ts";
import { createHistoryView } from "./historyView.ts";
import { createPlayHereLoader } from "./playHereLoader.ts";
import {
  createDebuggerHooks,
  newDebuggerLoaderState,
  type DebuggerLoaderState,
} from "./debugLoader.ts";
import type { DebuggerState, PreviewPreparedSession } from "./debuggerState.ts";
import type { HistoryDrive } from "./historyDrive.ts";
import type {
  HistoryAnchor,
  HistoryBatch,
  HistoryBoot,
  HistoryClockRun,
  HistoryCommittedPatch,
  HistoryEndReason,
  HistoryEvent,
  HistoryEventCause,
  HistoryRecording,
  HistoryRoomMark,
  HistorySyncMark,
} from "../../../src/agent/history.ts";
import type { BootMessage } from "./workerProtocol.ts";
import type { HostAnswerOutcome } from "./hostRequests.ts";
import type { HostRngState, RngPolicy } from "../../../src/runtime/rng.ts";

/** The only platform access worker modules get: the post boundary and a clock. */
export interface WorkerPorts {
  control(message: WorkerControl, transfer?: Transferable[]): void;
  presentation(message: WorkerPresentation, transfer?: Transferable[]): void;
  /** performance.now */
  now(): number;
  /**
   * The unsigned 16-bit word a zero-state RNG draw consumes — the
   * BIOS-clock read's modern stand-in (docs/fidelity.md, "Original RNG").
   * The real worker wires crypto.getRandomValues; tests inject a
   * deterministic sequence so a recorded `reseed` event is predictable.
   */
  seedWord?: () => number;
  /**
   * setTimeout for deferred retries (history resend backoff). A test port
   * that omits it leaves retries to the explicit historyRetry command.
   */
  schedule?: ((fn: () => void, ms: number) => unknown) | undefined;
  cancelSchedule?: ((timer: unknown) => void) | undefined;
}

/** Settings the boot message owns; a replay reset keeps them. */
interface BootState {
  project: HistoryProjectDocuments | undefined;
  authorRooms: boolean;
  createAllowed: boolean;
  selectedSoundDevice: number;
  liveDictionary: Map<string, number>;
  authoredWords: Uint8Array | null;
  currentBootFiles: Map<string, Uint8Array> | null;
  currentDictionary: Map<string, number> | null;
  /** The boot's interpreter-profile override; null detects from the files. */
  profile: ProfileId | null;
  amigaRegion: "ntsc" | "pal";
  /** The running session's PC display; replays and replacements keep it. */
  pcDisplay: PcDisplay;
  /**
   * The engine option `adoptDeclaredScriptSize` for an authored project;
   * replays and replacements keep it (docs/fidelity.md, "Authored script
   * buffer on live edits").
   */
  adoptDeclaredScriptSize: boolean;
  legacyRoomMemory: boolean;
}

/** worker/input.ts */
interface InputState {
  observeSentences: boolean;
  sentence: PendingSentence | null;
  /** Queued key presses; a parked key wait is answered straight from here. */
  keyQueue: number[];
  /** Admitted walking releases and later walking keys wait for ordinary input. */
  deferredMovement: number[];
  inputBuffer: string[];
  /**
   * Typing behind an unread key or command, in arrival order; the first is always an edit.
   * It enters the game and the recording once that input is read.
   */
  waitingTyping: Inbound<"key" | "edit" | "input">[];
  /** Pointer clicks awaiting the next input phase's takePointerClicks drain. */
  clickQueue: [number, number][];
  joystick: JoystickSample | null;
  joystickObserved: boolean;
  /** The suspended interaction waits on a player key, not a host request. */
  keyWaiting: boolean;
}

/** worker/hostRequests.ts */
interface HostRequestsState {
  hostRequestSerial: number;
  scratchTimer: unknown | null;
  /**
   * The host request currently in flight, or null when none is. The engine's
   * pendingInteraction armed before the request posted; the matching
   * hostAnswer message feeds deliverHostResponse.
   */
  hostRequestOutstanding: { generation: number; id: number; op: string; authoring: boolean } | null;
  /** A reenter suspended on room authoring owes the host a `reentered`. */
  pendingReenter: boolean;
}

/** worker/replay.ts */
interface ReplayState {
  /** Virtual replay time and observation order; the RNG belongs to run.rng. */
  replay: { tick: number; revision: number } | null;
  /**
   * The tape's recorded BIOS-clock words — each `reseed` event's value in
   * draw order — drained one per zero-state draw a history replay hits.
   * Empty for a walkthrough replay, which carries no recorded lane.
   */
  reseeds: number[];
  reseedCursor: number;
  replayRequest: number | null;
  lastReplaySeed: number | null;
  rngVersion: 1 | 2;
  isSeeking: boolean;
  currentSessionId: number;
  /**
   * A scratch session replaying a recorded history still resolves prompts
   * through host requests — the recorded stream carries their answers — while
   * a walkthrough replay drives the engine's own dialogs with recorded keys.
   */
  historyReplay: boolean;
  /** Whether the recorded restore answer drains raw-only queues. */
  /**
   * Restore points the runner asked for at walkthrough checkpoints — the
   * same payload a history anchor carries, held in memory for backward
   * seeks. Keyed by replay tick; a new tape (`resetReplay`) or session
   * (`boot`, `exitReplay`) clears the set so a stale snapshot can never
   * land on a different trajectory.
   */
  snapshots: Map<number, ReplaySnapshot>;
}

/** A complete resumable replay position — the `historyAnchor` recipe. */
export interface ReplaySnapshot {
  tick: number;
  cycle: number;
  image: Uint8Array;
  replay: EngineReplayState;
  rng: number;
  rngPolicy?: RngPolicy;
  keyQueue: number[];
  deferredMovement: number[];
  inputBuffer: string[];
  clickQueue: [number, number][];
  joystick?: JoystickSample | null;
  requestSerial: number;
  clock: ReturnType<CycleClock["snapshot"]>;
  soundRemainder: number;
}

/** worker/cycle.ts */
interface CycleState {
  timer: number | null;
  soundTimer: number | null;
  /** Region-rate sound-clock ticks since session start — history's tick timeline. */
  tickCount: number;
  /** Interpreter cycles completed since boot; the frame ring's timeline. */
  cycleCount: number;
  lastCycleReportAt: number;
  lastHistoryAt: number;
  initialLogicStarted: boolean;
  /** A room entry that began under a pause yielded mid-pass; paused polls finish it. */
  pausedEntry: boolean;
  lastInputReady: boolean;
  /**
   * The remix freeze. A `pause` message sets it; messages from one sender are
   * delivered in order, so a pause posted before a query is always applied
   * before the query is served — at most one more cycle runs first, and that
   * cycle is invisible since nobody reads state before the freeze lands.
   */
  paused: boolean;
  /**
   * A boot record's clock awaiting the first unpaused poll. Adoption parks
   * the session; a parked poll discards accumulators, so the recorded pacing
   * state applies only when the host actually releases the pause.
   */
  pendingClock: { remainder: number; increments: number; paused: boolean } | null;
  /** A pass that never returns: since when, for which image, and what the page was told. */
  repeating: { since: number | null; patchGeneration: number; logic: number | null };
  /** What the page was told when this run stopped: it neither runs nor saves from there. */
  stopped: GameStop | null;
}

/** worker/autosave.ts */
interface AutosaveState {
  autosaveIntervalMs: number;
  autosaveFiles: boolean;
  lastAutosaveAt: number;
  lastAutosaveCycle: number;
  lastPatchGeneration: number;
  /** A forced checkpoint the boundary refused; each host poll retries it. */
  checkpointDue: boolean;
  /**
   * A stuck game's moment came back to Play at this cycle, or the game stopped on an error in it;
   * progress is saved from the next one on.
   */
  heldCycle: number;
}

/** worker/presentation.ts — the frame sameness cache. */
interface PresentationState {
  recentRing: FrameRing;
  historyRing: FrameRing;
  lastVisual: Uint8Array | null;
  lastPriority: Uint8Array | null;
  lastText: Uint8Array | null;
  lastWindowOverlay: Uint8Array | null;
  lastOwnership: Uint16Array | null;
  /** show.obj preview mask of the last published frame (null while closed). */
  lastPreview: Uint8Array | null;
  /** Cel provenance of the last published CGA frame (null on other displays). */
  lastCel: Uint8Array | null;
  /** PC display and Amiga region of the last published frame, as "display/region". */
  lastDisplay: string;
  lastPicture: Uint8Array | null;
  lastPicturePriority: Uint8Array | null;
  lastObjectsJson: string;
  lastPicRow: number;
  lastTextMode: boolean;
  /** Amiga title of the last published frame (null when hidden; undefined before the first). */
  lastStatusBar: string | null | undefined;
  /** Gadget labels of the last published frame, serialized; "" for none. */
  lastGadgetsJson: string;
  /** The Amiga strip of the last published frame, serialized; "" for none. */
  lastMenuJson: string;
  lastMenuAvailable: boolean;
  lastPcClickWalkReady: boolean;
  lastPcModalClickToken: string | null;
  lastInputEnabled: boolean;
  lastReleaseGate: number;
  lastModal: string | null;
  /** patchGeneration of the last published frame — patches republish identity. */
  lastPatchGen: number;
  lastControls: string;
  lastInputEdit: string | null;
  /** Last shake step posted, as its JSON, so only changes cross the port. */
  lastShake: string;
  lastSoundEnabled: boolean | null;
}

/** worker/debug.ts */
interface DebugState {
  /** Inspector channels armed by the host; each costs real per-cycle work. */
  channels: { ownership: boolean; objects: boolean; trace: boolean; picture: boolean };
  debugEvents: DebugEvent[];
  debugEventSeq: number;
  prevVars: Uint8Array | null;
  prevFlags: Uint8Array | null;
  traceRing: StampedTrace[];
  traceSeq: number;
  /**
   * Records produced but not yet posted. Bounded by TRACE_PENDING_CAP —
   * a stalled consumer evicts the oldest records and counts the loss in
   * traceDropped rather than letting the backlog grow without limit.
   */
  pendingTrace: StampedTrace[];
  /** Stream instance: bumped on disarm and session reset so stale acks drop. */
  traceEpoch: number;
  /** Monotonic batch sequence the host acknowledges with traceAck. */
  traceBatch: number;
  /** Posted-but-unacked trace batches; bounds the posted-message queue. */
  traceInFlight: number;
  /** Records evicted from pendingTrace since the last posted batch. */
  traceDropped: number;
}

/** worker/journal.ts — the world-map observation stream. */
interface JournalState {
  /** Entries posted this session. */
  seq: number;
  /** Last observed room; null until the first boundary after boot. */
  lastRoom: number | null;
  lastScore: number;
  /** Carried item numbers at the last entry, for the next delta. */
  lastCarried: number[];
  /** The cause the next observed transition must be attributed to. */
  pendingCause: "restore" | "reenter" | "jump" | "restart" | null;
  /**
   * Transitions recorded at this boundary, awaiting the flush stamp. Score
   * and carried items are captured at record time, before the new room's
   * logic can change them.
   */
  pending: {
    from: number | null;
    to: number;
    cause: RoomTransitionCause;
    edge?: EdgeSide;
    score: number;
    carried: number[];
  }[];
}

/** worker/history.ts — the always-on recording stream. */
interface HistoryState {
  /** Bumped per boot so a replaced session's historyAcks drop. */
  epoch: number;
  /**
   * The recording session's persisted identity, drawn fresh per boot.
   * Segment ids are `<session>.s<n>` — unique across workers and reloads,
   * so two sessions recording the same game never write to one segment.
   */
  session: string;
  /** The serial counts segments within this session. */
  segmentSerial: number;
  /** The open segment's id; null between an end and the next safe boundary. */
  segment: string | null;
  /** Next event sequence number within the open segment. */
  seq: number;
  /** The last moment outside every pass: where the segment ends when the game stops in one. */
  moment: { seq: number; tick: number };
  /** tickCount/cycleCount at segment start — event stamps are relative. */
  tickBase: number;
  cycleBase: number;
  /** The batch being accumulated; posted whole. */
  open: {
    events: HistoryEvent[];
    marks: HistoryRoomMark[];
    sync: HistorySyncMark[];
    clock: HistoryClockRun[];
  };
  openBytes: number;
  /**
   * Region-rate sound ticks discharged inside the current host poll — the poll's
   * clock observation counts them directly: they precede the poll's cycle
   * decision.
   */
  pendingSound: number;
  /**
   * Sound ticks discharged OUTSIDE a poll — the sound timer or a
   * mid-dispatch advance. They spill into the event stream as a `clock`
   * cause the moment a recorded boundary follows (a pause or input that
   * arrived after the mutation must replay after it); when a poll reaches
   * them first they simply fold into its observation.
   */
  pendingSpill: number;
  /** The tick the current spill began on — the clock event's stamp. */
  spillTick: number;
  /** True while a host-poll step runs — discharges inside it are lane-counted. */
  inPoll: boolean;
  /**
   * A `historyEnd` query awaiting a fully durable tape: the reply holds
   * until every posted and queued batch is acked, so eject cannot kill the
   * worker with its tail still owed an ack.
   */
  pendingEndReply: number | null;
  /** Closed batches awaiting in-flight credit, with their serialized sizes. */
  queue: { batch: HistoryBatch; size: number }[];
  queuedBytes: number;
  queuedEvents: number;
  /** Posted-but-unacked batches; retained for resend until the host acks. */
  sent: HistoryBatch[];
  /** Monotonic batch counter for the epoch the host acknowledges. */
  batch: number;
  /** cycleCount at the last sync mark. */
  lastSyncCycle: number;
  /** A budget-ended segment restarts at the next resumable boundary. */
  resumePending: boolean;
  /** The segment a resumed boot continues from; cleared on a fresh boot. */
  resumedFrom: { segment: string; seq: number; tick: number } | null;
  /** Serialized bytes + events posted under the open segment (rollover bound). */
  segmentBytes: number;
  segmentEvents: number;
  /** Backoff timer for resending un-acked batches; null while disarmed. */
  resendTimer: unknown;
  /** Current resend backoff in ms; resets on progress. */
  resendDelay: number;
}

/** worker/historyView.ts — the scratch session replaying the live recording. */
interface HistoryViewState {
  /** The recording under view; null when no view session is open. */
  recording: HistoryRecording | null;
  /** Index into recording.segments the drive is on. */
  segment: number;
  /**
   * The open session's serial: every start bumps it, every position report
   * carries it, and a take must echo it — a take a stale session issued is
   * refused even when its position coincidentally matches.
   */
  generation: number;
  /** The incremental replay drive; owns the scratch context. */
  drive: HistoryDrive | null;
  /** In-flight chunked request id — a newer request supersedes it. */
  request: number | null;
  /** The pending chunk's timer while a long drive is in flight. */
  timer: ReturnType<typeof setTimeout> | null;
}

/** worker/recording.ts */
interface RecordingState {
  /**
   * The active player-action recording for a stored game test: every player
   * action the interpreter receives, stamped with the interpreter cycle at
   * the moment it arrives, plus the messages the game printed while
   * recording. null while not recording.
   */
  recording: {
    tape: OperationRecorder;
    events: RecordedEvent[];
    printed: string[];
    tainted: string | null;
  } | null;
}

export type Inbound<T extends WorkerInbound["type"]> = Extract<WorkerInbound, { type: T }>;

/**
 * The context's function table: the only way one module reaches another's
 * functions. createWorkerContext fills it from the modules that have landed;
 * engine.worker.ts seeds the rest while they still live there.
 */
export interface WorkerFns {
  // input.ts
  setKeyWaiting(waiting: boolean): void;
  flushDeferredMovement(): void;
  deliverQueuedKey(): void;
  onKey(msg: Inbound<"key">): void;
  onDirection(msg: Inbound<"direction">): void;
  onClick(msg: Inbound<"click">): void;
  onMenu(msg: Inbound<"menu">): void;
  onJoystick(msg: Inbound<"joystick">): void;
  pollJoystickInput(): void;
  onInput(msg: Inbound<"input">): void;
  onEdit(msg: Inbound<"edit">): void;
  releaseTyping(): void;
  onDismissPrint(msg?: Inbound<"dismissPrint">): void;
  onPcModalClick(msg: Inbound<"pcModalClick">): void;
  // hostRequests.ts
  postHostRequest(op: HostRequestOp, context: Record<string, unknown>): never;
  settleHostRequest(outstanding: { op: string; authoring: boolean }): void;
  abandonHostRequest(): void;
  deliverHostResponse(
    op: string,
    response: string,
    committed?: HistoryCommittedPatch | null,
  ): HostAnswerOutcome | undefined;
  onHostAnswer(msg: Inbound<"hostAnswer">, committed?: HistoryCommittedPatch | null): void;
  onReenter(msg: Inbound<"reenter">, atOnce?: boolean): void;
  // playHere.ts
  onPlayHere(msg: Inbound<"playHere">): void;
  // replay.ts
  postReplay(blocked: string | null, fullState?: boolean): void;
  onReplayAdvance(msg: Inbound<"replayAdvance">): void;
  onReplayPause(msg: Inbound<"replayPause">): void;
  onReplaySnapshot(msg: Inbound<"replaySnapshot">): void;
  onReplayRestore(msg: Inbound<"replayRestore">): void;
  onResetReplay(msg: Inbound<"resetReplay">): void;
  onExitReplay(): void;
  // cycle.ts
  /**
   * One engine tick — the worker's single controlled-completion point.
   * With execution control armed, returns whether this tick ran a pass to
   * its post-logic tail (counted here, exactly once); a debugger stop,
   * cooperative yield or fresh suspension returns false. Unarmed ticks
   * always return false: the scheduler branch counts their completion.
   */
  tickEngine(): boolean;
  /**
   * Runs `run` as one worker tick entry — for callers whose engine tick is
   * wrapped in a recorded operation. Same contract as tickEngine's
   * completion half: armed and the pass reached its tail → counted and
   * true; otherwise false.
   */
  runTickEntry(run: () => void): boolean;
  recordedClock(): void;
  advanceSoundClock(authoring?: boolean): void;
  /**
   * One host poll — the shared step the timer body and both replay drives
   * run. `obs` supplies the tape's recorded scheduler decision (sound
   * ticks discharged, whether the cycle poll fired); each field falls back
   * to the clock's own derivation. Returns whether a logic cycle ran.
   */
  stepHostTick(now: number, obs?: { sound?: number; cycle?: boolean }): boolean;
  /** One host-poll pass — the timer body, also driven directly by tests. */
  hostTick(entering?: boolean): void;
  poll(entering?: boolean): void;
  finishCycle(): void;
  startTimers(): void;
  stopTimers(): void;
  onPause(msg: Inbound<"pause">): void;
  // autosave.ts
  autosave(force: boolean): boolean;
  onFlush(msg: Inbound<"flush">): void;
  onCheckpoint(msg: Inbound<"checkpoint">): void;
  // presentation.ts
  postFrame(capture?: boolean): void;
  onFrames(msg: Inbound<"frames">): void;
  onRenderFrame(): void;
  // debug.ts
  captureStateDiffs(): void;
  applyTraceChannel(): void;
  flushTraceBatch(): void;
  onDebug(msg: Inbound<"debug">): void;
  onDebugWrite(msg: Inbound<"debugWrite">): void;
  onDebugTrace(msg: Inbound<"debugTrace">): void;
  onDebugEvents(msg: Inbound<"debugEvents">): void;
  onTraceAck(msg: Inbound<"traceAck">): void;
  // journal.ts
  armJournal(): void;
  noteTransition(): void;
  rebaselineJournal(): void;
  markReenter(): void;
  markRestore(): void;
  markJump(): void;
  // history.ts — the stored game-test session also lives there
  onStartRecording(msg: Inbound<"startRecording">): void;
  onStopRecording(msg: Inbound<"stopRecording">): void;
  onCancelRecording(): void;
  // history.ts
  historyBoot(msg: BootMessage): void;
  historyRecord(cause: HistoryEventCause): void;
  /** One host poll's clock observation: pending sound count + cycle fired. */
  historyClockObs(cycleFired: boolean): void;
  /** Returns the recorded position the mark landed at, for the journal link. */
  historyMark(
    to: number,
    via: string,
    edge?: EdgeSide,
  ): { segment: string; seq: number; tick: number } | null;
  historyAnchor(reason: HistoryAnchor["reason"]): void;
  historyBoundary(): void;
  historyEnd(reason: HistoryEndReason): void;
  historyMoment(): void;
  historyStop(): void;
  historyResume(): void;
  historyFlush(reason?: HistoryAnchor["reason"]): void;
  /** The parked live session's resume point — the retained original. */
  historySnapshot(cold?: boolean, allowUndrawn?: boolean, leavePass?: boolean): HistoryBoot | null;
  onHistoryAck(msg: Inbound<"historyAck">): void;
  /** The eject handshake: end the segment, reply once the tail is durable. */
  onHistoryEnd(msg: Inbound<"historyEnd">): void;
  onHistoryRetry(): void;
  // historyView.ts
  onHistoryViewStart(msg: Inbound<"historyViewStart">): void;
  onHistoryViewSeek(msg: Inbound<"historyViewSeek">): void;
  onHistoryViewAdvance(msg: Inbound<"historyViewAdvance">): void;
  onHistoryViewEnd(): void;
  onHistoryViewTake(msg: Inbound<"historyViewTake">): void;
  onHistoryRetain(msg: Inbound<"historyRetain">): void;
  onHistoryViewRestore(msg: Inbound<"historyViewRestore">): void;
  // debugController.ts — the execution-controller session
  onDebugAttach(msg: Inbound<"debugAttach">): void;
  onDebugDetach(msg: Inbound<"debugDetach">): void;
  onDebugConfigure(msg: Inbound<"debugConfigure">): void;
  onDebugPause(msg: Inbound<"debugPause">): void;
  onDebugResume(msg: Inbound<"debugResume">): void;
  onDebugRunTo(msg: Inbound<"debugRunTo">): void;
  onDebugInspect(msg: Inbound<"debugInspect">): void;
  onDebugEvaluate(msg: Inbound<"debugEvaluate">): void;
  onDebugSetValues(msg: Inbound<"debugSetValues">): void;
  /**
   * Post-entry hook every engine-driving path ends on: lands a deferred
   * control arm/disarm at the first completed-cycle boundary and publishes
   * any stop the entry latched — so a stop inside advanceClock/soundTick
   * reports before the next atomic operation in the same outer loop.
   */
  debugAfterEntry(): void;
  /**
   * A run-replacing command (patch/restore/reenter/playHere/adopt) releases
   * the debugger latch before the replacement's engine asserts run.
   */
  debugBeforeReplace(): void;
  prepareDebugReplacement(
    engine: Engine,
    authority?: Pick<PreviewPreparedSession, "sources" | "sourceBindings" | "bindings">,
  ): PreviewPreparedSession;
  /** The run's identity changed: mint a new epoch, rebind against the build. */
  debugSessionReplaced(stopAtFirstInstruction?: boolean): void;
  /** True while an attach owns this engine session. */
  debugAttached(): boolean;
  /** The engine's stop latch is held — the freeze every entry consults. */
  debugStoppedHeld(): boolean;
  /**
   * A resumable-boundary image cannot describe a debugger-parked or armed
   * mid-pass engine: autosave/checkpoint callers keep their last good image.
   */
  debugCaptureBlocked(): boolean;
  // previewAdmission.ts — the play-preview lane, landing with the lazy
  // controller; the inert seam answers an explicit refusal on every other
  // context.
  /**
   * One previewUpdate request: validate the complete candidate detached,
   * commit it through the real Engine at the strict idle boundary, then
   * publish exactly one correlated previewUpdateResult.
   */
  onPreviewUpdate(msg: Inbound<"previewUpdate">): void;
  /** The read-only reconciliation query answering a previewUpdateStatus. */
  onPreviewStatus(msg: Inbound<"previewUpdateStatus">): void;
  /**
   * debugController.ts seam: install a prevalidated preview session — fresh
   * epoch, verified build, sources and rebound plans — by bounded
   * assignments only, after the native commit landed. Silent by contract:
   * the single previewUpdateResult carries the new identity.
   */
  previewSessionInstall(prepared: PreviewPreparedSession): void;
}

/** Create runs its own game and holds the moment Play returns to. */
export interface CreateProgress {
  mode: "create";
  returnPoint: HistoryBoot;
  cycle: number;
  tick: number;
  room: number;
  /** Rooms of that moment that Create gave another number since. */
  rooms?: Map<number, number>;
  /** The game was stuck in a pass when Create opened, and its moment leaves that pass out. */
  stuck?: boolean;
  /** Exclude a stopped or ended Play run from a Project file, even after a repair. */
  stopped?: boolean;
}

/**
 * Play's own progress. A message that Create's change left open has no moment of its own until it
 * closes, so `held` is the one it came from: Create can open on it again.
 */
interface PlayProgress {
  mode: "play";
  held?: { engine: Engine; message: number; progress: CreateProgress };
}

/** All authority whose lifetime follows the running interpreter. */
export interface RunSession {
  generation: number;
  owner: {
    active: boolean;
    generation: number;
    epoch: number;
    answers: { generation: number; id: number; response: string }[];
  };
  progress: PlayProgress | CreateProgress;
  rng: HostRngState;
  scratchSlots: Record<string, { image: string; amigaRegion: "ntsc" | "pal" }>;
  engine: Engine | null;
  clocks: { sound: SoundClock; cycle: CycleClock };
  input: InputState;
  hostRequests: HostRequestsState;
  cycle: CycleState;
  autosave: AutosaveState;
  presentation: PresentationState;
  debug: DebugState;
  journal: JournalState;
  recording: RecordingState;
  projectAdmission: ProjectAdmissionState | null;
  debugger: DebuggerState;
}

export interface WorkerContext {
  appearanceLoading?: { queue: WorkerInbound[] } | undefined;
  imagePreviewEngine?: Engine | undefined;
  imageEgoPreview?:
    ((frame: ReturnType<Engine["getPresentation"]>, cycle: number) => void) | undefined;
  imagePreviewSerial?: number;
  ports: WorkerPorts;
  run: RunSession;
  /** Last browser edit received on this link, shared across engine replacements. */
  hostEditRevision: number;
  /** The engine's host facade; assigned right after creation (it closes over ctx). */
  host: EngineHost;
  boot: BootState;
  replay: ReplayState;
  history: HistoryState;
  view: HistoryViewState;
  /** Choosing Play invalidates visits still waiting for their module. */
  previewVisitSerial: number;
  /**
   * The page's last pause message. Every live run follows it across
   * replacements; a replay keeps its recorded pause in its own run.
   */
  livePause: boolean;
  /** The open Agent took that pause. */
  agentPause: boolean;
  /** The `repeatingLogic` the page last received; a replaced run clears it. */
  reportedRepeatingLogic: number | null;
  projectLoader: {
    loading: Promise<void> | null;
    installed: boolean;
    queue: WorkerInbound[];
    prepareBoot?: (
      engine: Engine,
      boot: BootMessage,
    ) => { lane: ProjectAdmissionState; project: HistoryProjectDocuments };
    prepareReplacement?: (
      engine: Engine,
      project: HistoryProjectDocuments | undefined,
    ) => { lane: ProjectAdmissionState; project: HistoryProjectDocuments } | null;
    identity?: () => PreviewLaneIdentity | null;
    enterCreate?: (msg: Inbound<"projectCreate">) => void;
  };
  /** The controller's lazy loader (debugLoader.ts) — the inert seam's record. */
  debuggerLoader: DebuggerLoaderState;
  fns: WorkerFns;
}

export function createWorkerContext(ports: WorkerPorts): WorkerContext {
  const now = ports.now();
  const ctx: WorkerContext = {
    ports: {
      ...ports,
      presentation: (message, transfer) => {
        // A seek suppresses the transient stream — frames, mirrors, sound.
        // The forced autosave is the exception: a pagehide flush during a
        // seek must still reach storage, or the snapshot silently never lands.
        if (ctx.replay.isSeeking && message.type !== "autosave") return;
        ports.presentation(message, transfer);
      },
    },
    run: newRunSession(now),
    hostEditRevision: 0,
    host: undefined as unknown as EngineHost,
    boot: {
      project: undefined,
      authorRooms: false,
      createAllowed: false,
      selectedSoundDevice: 1,
      liveDictionary: new Map(),
      authoredWords: null,
      currentBootFiles: null,
      currentDictionary: null,
      profile: null,
      amigaRegion: "ntsc",
      pcDisplay: "ega",
      adoptDeclaredScriptSize: false,
      legacyRoomMemory: false,
    },
    replay: {
      replay: null,
      reseeds: [],
      reseedCursor: 0,
      replayRequest: null,
      lastReplaySeed: null,
      rngVersion: 1,
      isSeeking: false,
      snapshots: new Map(),
      currentSessionId: 0,
      historyReplay: false,
    },
    history: {
      epoch: 0,
      session: "",
      segmentSerial: 0,
      segment: null,
      seq: 0,
      moment: { seq: 0, tick: 0 },
      tickBase: 0,
      cycleBase: 0,
      open: { events: [], marks: [], sync: [], clock: [] },
      openBytes: 0,
      pendingSound: 0,
      pendingSpill: 0,
      spillTick: 0,
      inPoll: false,
      pendingEndReply: null,
      queue: [],
      queuedBytes: 0,
      queuedEvents: 0,
      sent: [],
      batch: 0,
      lastSyncCycle: 0,
      resumePending: false,
      resumedFrom: null,
      segmentBytes: 0,
      segmentEvents: 0,
      resendTimer: null,
      resendDelay: 4_000,
    },
    view: {
      recording: null,
      segment: 0,
      generation: 0,
      drive: null,
      request: null,
      timer: null,
    },
    previewVisitSerial: 0,
    livePause: false,
    agentPause: false,
    reportedRepeatingLogic: null,
    projectLoader: { loading: null, installed: false, queue: [] },
    debuggerLoader: newDebuggerLoaderState(),
    fns: {} as WorkerFns,
  };
  Object.assign(ctx.fns, createInput(ctx));
  Object.assign(ctx.fns, createHostRequests(ctx));
  Object.assign(ctx.fns, createReplay(ctx));
  Object.assign(ctx.fns, createCycle(ctx));
  Object.assign(ctx.fns, createAutosave(ctx));
  Object.assign(ctx.fns, createPresentation(ctx));
  Object.assign(ctx.fns, createDebug(ctx));
  Object.assign(ctx.fns, createJournal(ctx));
  Object.assign(ctx.fns, createHistory(ctx));
  // The viewer opens scratch sessions of its own through this same factory.
  Object.assign(ctx.fns, createHistoryView(ctx, createWorkerContext));
  Object.assign(ctx.fns, createPlayHereLoader(ctx));
  // The execution controller stays off the startup path: every context
  // carries the inert hooks and the session record, and the real table
  // lands through the lazy loader's one-shot import on first actual use
  // (debugLoader.ts). Fake-port tests may install it synchronously.
  Object.assign(ctx.fns, createDebuggerHooks(ctx));
  return ctx;
}
