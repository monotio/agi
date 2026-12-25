/**
 * The worker link: worker lifetime, the onmessage dispatch table, query
 * plumbing and the text hook. The controllers the wire dispatches to are a
 * function table (`deps`) useEngine fills after every controller exists, so
 * construction order never matters.
 */
import type { ProfileId } from "../../../src/runtime/profile.ts";
import type { AgentHandler, LlmRequest } from "../agent/hostRequests.ts";
import type { AgiAudio } from "../audio/AgiAudio.ts";
import { WORKER_SOUND_STREAM_NAMESPACE } from "../audio/soundTiming.ts";
import { deliverSoundTick } from "../audio/useAudioController.ts";
import type { BootedGame, Frame } from "../project/gameTypes.ts";
import type { HistoryBatch } from "../../../src/agent/history.ts";
import { decodeTextRows } from "../project/gameTypes.ts";
import type { ReplayDriver, ReplayObservation } from "../walkthrough/replay.ts";
import { writeResumePointer } from "../saves/resumePointer.ts";
import { resolveProgressTarget } from "../project/progressBinding.ts";
import type { EngineState, ModalKind, TextHook } from "./useEngineTypes.ts";
import type { LogAgentFn } from "../play/useInputController.ts";
import { gameStoppedText } from "./gameStopped.ts";
import { createPatchWaiters, createWorkerQueries } from "./workerQueries.ts";
import { markBehindStorage } from "../project/projectTransaction.ts";
import type {
  GameStop,
  WorkerInbound,
  WorkerOutbound,
  WorkerQueryPayload,
  WorkerQueryType,
} from "../worker/workerProtocol.ts";

/** Controllers the wire dispatches to; useEngine fills it once each exists. */
interface WorkerLinkDeps {
  missedSentence?(msg: Extract<WorkerOutbound, { type: "missedSentence" }>): void;
  projectBooted?(msg: Extract<WorkerOutbound, { type: "booted" }>): void;
  projectClosed?(preservePlayOwnership?: boolean): void;
  playOwnershipRetained?(): void;
  repeatingLogic?(logic: number | null): void;
  /** The game stands still at a room with no LOGIC or an error, or null once it runs again. */
  gameStopped?(stop: GameStop | null): void;
  recordingReset?(): void;
  resetScreenState(): void;
  cancelPrompt(): void;
  handleAutosave(msg: Extract<WorkerOutbound, { type: "autosave" }>): void;
  /** Persist one history batch; true answers it with a historyAck. */
  handleHistoryBatch(msg: {
    epoch: number;
    batch: HistoryBatch;
    profile?: ProfileId;
  }): Promise<boolean>;
  /** History-transport position reports — progress and terminal replies. */
  handleHistoryView(msg: Extract<WorkerOutbound, { type: "historyView" }>): void;
  handleFlushed(msg: Extract<WorkerOutbound, { type: "flushed" }>): void;
  handleRestored(msg: Extract<WorkerOutbound, { type: "restored" }>): void;
  handleRecoveryError?(message: string): boolean;
  handleSaveSlotRequest(
    op: "restore" | "saveList" | "saveWrite",
    context: Record<string, unknown>,
  ): Promise<string> | string;
  handlePromptRequest(
    op: "getnum" | "getstring" | "saveDescription",
    context: Record<string, unknown>,
  ): Promise<string>;
  handleRoomAuthoring(req: LlmRequest, agent: AgentHandler): Promise<string>;
  /**
   * Runs after a successful hostAnswer is posted — the tape has the answer
   * cause, so follow-up traffic (the authoring checkpoint) lands after it.
   */
  hostAnswered?(req: LlmRequest): void;
  getAgentSession(): AgentHandler | null;
  getReplayDriver(): ReplayDriver;
  /** The game ran quit: leave for Home and say so there. */
  gameQuit(): void;
  /** The live game's cycle heartbeat — the Start over note counts game time from it. */
  observeCycle?(msg: Extract<WorkerOutbound, { type: "cycle" }>): void;
  /** A live room transition — entering another room closes the Start over note. */
  observeRoom?(msg: Extract<WorkerOutbound, { type: "roomTransition" }>): void;
  /**
   * Debugger session events that are not query replies — stops, detach and
   * session-reset notices, answer-ready and logpoint output.
   */
  handleDebugEvent?(
    msg: Extract<
      WorkerOutbound,
      {
        type:
          "debugStopped" | "debugDetached" | "debugSessionReset" | "debugAnswerReady" | "debugLog";
      }
    >,
  ): void;
}

/**
 * The outbound dispatch table. Required on every member: a protocol type
 * without a handler is a compile error here, not a message dropped at
 * runtime. The exhaustive suite in test/worker-link.test.ts delivers each
 * member once, and a negative fixture there pins this shape.
 */
export type WorkerOutboundHandlers = {
  [K in WorkerOutbound["type"]]: (msg: Extract<WorkerOutbound, { type: K }>) => void;
};

export interface WorkerLinkOptions {
  readonly state: EngineState;
  readonly hook: TextHook;
  readonly audio: AgiAudio | null;
  readonly onFrame: (frame: Frame) => void;
  readonly logAgent: LogAgentFn;
  readonly getBootedGame: () => BootedGame | null;
  readonly getActiveWalkthroughSession: () => number;
  readonly observationListeners: Set<(obs: ReplayObservation) => void>;
  /** A refused install nobody awaited put the running game behind storage. */
  readonly onBehindStorage?: (() => void) | undefined;
}

export function useWorkerLink(options: WorkerLinkOptions) {
  const { state, hook, onFrame, logAgent, observationListeners } = options;
  const deps = {} as WorkerLinkDeps;

  let workerSoundEpoch = 0;
  let boundSoundAudio: AgiAudio | null = null;
  let boundSoundEpoch = 0;
  function bindWorkerSoundStream(epoch: number): AgiAudio | null {
    const audio = options.audio;
    if (!audio) return null;
    if (boundSoundAudio !== audio || boundSoundEpoch !== epoch) {
      audio.bindStreamNamespace({ namespace: WORKER_SOUND_STREAM_NAMESPACE, epoch });
      boundSoundAudio = audio;
      boundSoundEpoch = epoch;
    }
    return audio;
  }

  /**
   * The worker's room-authoring suspension is a named audio pause owner, not
   * a `paused || state.paused` OR: a local overlay releasing its hold must not
   * lift a still-active worker freeze, and the worker's release must not lift
   * an overlay's. Doubles that predate the owner API keep the old join.
   */
  const setWorkerAudioPause = (paused: boolean) => {
    const audio = options.audio;
    if (!audio) return;
    if (typeof audio.setPauseOwner === "function") audio.setPauseOwner("worker", paused);
    else audio.setPaused(paused || state.paused);
  };

  /**
   * The debugger's own audio hold — a distinct pause owner so releasing it
   * never lifts the worker-authoring or ambient holds. Only the epoch that
   * raised it may release it; a replaced worker's hold dies with the worker.
   */
  let debugAudioEpoch: number | null = null;
  const setDebugAudioPause = (paused: boolean, epoch?: number) => {
    const audio = options.audio;
    if (!audio) return;
    if (typeof audio.setPauseOwner !== "function") return;
    if (paused) {
      debugAudioEpoch = epoch ?? null;
      audio.setPauseOwner("debugger", true);
    } else if (epoch === undefined || debugAudioEpoch === epoch) {
      debugAudioEpoch = null;
      audio.setPauseOwner("debugger", false);
    }
  };

  let worker: Worker | null = null;
  let hostEditRevision = 0;
  function sendEdit(text: string): void {
    worker?.postMessage({
      type: "edit",
      text,
      revision: ++hostEditRevision,
    } satisfies WorkerInbound);
  }

  let pendingHostRequest: { generation: number; id: number; abort: AbortController } | null = null;
  function abandonHostRequest(): void {
    const pending = pendingHostRequest;
    pendingHostRequest = null;
    pending?.abort.abort();
  }
  let latestFrame: Frame | null = null;
  const workerQueries = createWorkerQueries();
  const patchWaiters = createPatchWaiters();
  // A replaced worker answers neither its queries nor its patch acks.
  const drainPendingQueries = (err?: Error) => {
    workerQueries.drainPendingQueries(err);
    patchWaiters.drainPatchWaiters(err);
  };

  /** Every worker's host requests follow the current idle-boundary session replacement. */
  const currentSessionAgent: AgentHandler = {
    handle: async (request, beforeAdopt) =>
      (await deps.getAgentSession()?.handle(request, beforeAdopt)) ?? "",
  };

  /** Publish the engine's text surface for tests and the debug bundle. */
  function publishText(text: Uint8Array, modal: ModalKind | null, textMode: boolean): void {
    const rows = decodeTextRows(text);
    state.rows = rows;
    state.modal = modal;
    state.textMode = textMode;
    hook.rows = rows;
    hook.modal = modal;
    hook.textMode = textMode;
    publishHook();
  }

  /** Mirror the text hook onto the window: production e2e verifies engine text through it. */
  function publishHook(): void {
    if (typeof window !== "undefined") window.__AGI_TEXT__ = hook;
  }

  /**
   * Host-request services: getnum/getstring/saveDescription open a modal
   * input and suspend the worker until the player submits; restore and the
   * save slots touch localStorage. Room authoring passes through to the
   * game agent.
   */
  function hostRequestHandler(agent: AgentHandler): AgentHandler {
    return {
      async handle(req) {
        if (req.op === "restore" || req.op === "saveList" || req.op === "saveWrite") {
          return deps.handleSaveSlotRequest(req.op, req.context);
        }
        if (req.op === "getnum" || req.op === "getstring" || req.op === "saveDescription") {
          return deps.handlePromptRequest(req.op, req.context);
        }
        return deps.handleRoomAuthoring(req, agent);
      },
    };
  }

  /** Terminate the current worker and forget it (eject / shutdown paths). */
  function terminateWorker(): void {
    abandonHostRequest();
    deps.projectClosed?.();
    worker?.terminate();
    worker = null;
    state.pcModalClickToken = null;
    // A dead worker holds no audio pause.
    setWorkerAudioPause(false);
    setDebugAudioPause(false);
    patchWaiters.drainPatchWaiters(new Error("engine worker stopped"));
  }

  /** End any shake on screen; lifecycle's screen reset calls this. */
  function clearShake(): void {
    state.shake = null;
  }

  function spawnWorker(preservePlayOwnership = false): Worker {
    abandonHostRequest();
    deps.projectClosed?.(preservePlayOwnership);
    worker?.terminate();
    state.pcModalClickToken = null;
    options.audio?.stop();
    deps.resetScreenState();
    // A new session replaces the note about how the previous game ended.
    state.gameEnded = null;
    drainPendingQueries(new Error("engine worker replaced"));
    const w = new Worker(new URL("../worker/engine.worker.ts", import.meta.url), {
      type: "module",
    });
    wireWorker(w);
    if (preservePlayOwnership) deps.playOwnershipRetained?.();
    return w;
  }

  function wireWorker(w: Worker): void {
    abandonHostRequest();
    hostEditRevision = 0;
    const soundEpoch = ++workerSoundEpoch;
    bindWorkerSoundStream(soundEpoch);
    // Trace stream instance last seen from this worker; an epoch change
    // means the worker reset or re-armed the channel, so stale records drop.
    let traceEpochSeen = -1;
    // The map is required, not partial: a union member without a handler is a
    // type error here, so deleting one fails `npm run check` at compile time.
    const handlers: WorkerOutboundHandlers = {
      missedSentence: (msg) => deps.missedSentence?.(msg),
      // Opening inspection is answered only on the dedicated short-lived
      // worker gamePreview spawns; a game session never consumes one.
      gameInspection: () => {},
      gameInspectionError: () => {},
      // Query replies — each settles its pending promise with the payload the
      // request asked for (see WorkerQueryReplies / WorkerQueryPayload).
      engineState: (msg) => workerQueries.resolveQuery(msg.id, msg.state),
      objects: (msg) => workerQueries.resolveQuery(msg.id, msg.objects),
      frames: (msg) => workerQueries.resolveQuery(msg.id, msg.frames),
      checkpoint: (msg) => workerQueries.resolveQuery(msg.id, msg.image),
      exportFiles: (msg) => workerQueries.resolveQuery(msg.id, msg.files),
      savExported: (msg) => workerQueries.resolveQuery(msg.id, msg),
      savImported: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugWritten: (msg) => workerQueries.resolveQuery(msg.id, msg),
      playedHere: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugEvents: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugTrace: (msg) => workerQueries.resolveQuery(msg.id, msg),
      // The execution-controller protocol: replies settle their pending
      // query (debugError settles it refused); session events forward to the
      // debug session owner and the audio hold tracks its owning epoch.
      debugAttached: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugAck: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugConfigured: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugInspection: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugEvaluation: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugSetValuesAck: (msg) => workerQueries.resolveQuery(msg.id, msg),
      debugError: (msg) => {
        workerQueries.rejectQuery(msg.id, new Error(msg.error));
      },
      debugStopped: (msg) => deps.handleDebugEvent?.(msg),
      debugAnswerReady: (msg) => deps.handleDebugEvent?.(msg),
      debugLog: (msg) => deps.handleDebugEvent?.(msg),
      debugSessionReset: (msg) => deps.handleDebugEvent?.(msg),
      debugDetached: (msg) => {
        setDebugAudioPause(false, msg.epoch);
        deps.handleDebugEvent?.(msg);
      },
      debugAudio: (msg) => {
        if (msg.paused) setDebugAudioPause(true, msg.epoch);
        else setDebugAudioPause(false, msg.epoch);
      },
      recordingStarted: (msg) => workerQueries.resolveQuery(msg.id, msg),
      recordingStopped: (msg) => workerQueries.resolveQuery(msg.id, msg),
      recordingReset: () => deps.recordingReset?.(),
      // The play-preview lane's protocol: each settles its pending query —
      // the result is the request's one terminal settlement, the status its
      // read-only reconciliation.
      projectPlayed: (msg) => workerQueries.resolveQuery(msg.id, msg),
      projectCreated: (msg) => workerQueries.resolveQuery(msg.id, msg),
      previewUpdateResult: (msg) => workerQueries.resolveQuery(msg.id, msg),
      previewUpdateStatus: (msg) => workerQueries.resolveQuery(msg.id, msg),
      // The history transport's position reports: progress posts only update
      // the controller; the terminal one settles the requesting query.
      historyView: (msg) => {
        deps.handleHistoryView(msg);
        if (msg.final) workerQueries.resolveQuery(msg.id, msg);
      },
      historyRetained: (msg) => workerQueries.resolveQuery(msg.id, msg),
      historyEnded: (msg) => workerQueries.resolveQuery(msg.id, msg),
      historyRecovery: (msg) => workerQueries.resolveQuery(msg.id, msg),
      historyTaken: (msg) => workerQueries.resolveQuery(msg.id, msg),
      historyViewRestored: (msg) => workerQueries.resolveQuery(msg.id, msg),
      // The worker's acknowledgement that the freeze landed — the hook reads
      // the real pause state, not the request. The ack carries the
      // authoritative cycle counter too: the heartbeat only reports every
      // 250 ms, so a pause observed between reports would otherwise leave
      // the hook asserting against a stale count.
      paused: (msg) => {
        hook.paused = msg.paused;
        hook.cycle = msg.cycle;
      },
      // The worker parks on a player key (have.key, a selector, a
      // confirmation) without posting a host request; this flag mirrors that
      // wait so input routing and hints know a raw key resumes the game.
      waitingForKey: (msg) => {
        state.waitingForKey = msg.waiting;
      },
      repeatingLogic: (msg) => deps.repeatingLogic?.(msg.logic),
      // The live identity combines run generation and replayable request serial.
      // Abandoned completions cannot publish answers or follow-up checkpoints.
      hostRequest: (msg) => {
        abandonHostRequest();
        const { generation, id } = msg;
        const pending = { generation, id, abort: new AbortController() };
        pendingHostRequest = pending;
        const req: LlmRequest = {
          op: msg.op,
          context: msg.context,
        };
        // Lifetime belongs to this request identity, outside its authoring payload.
        Object.defineProperty(req, "signal", { value: pending.abort.signal });
        logAgent("request", `${req.op} ${JSON.stringify(req.context)}`);
        hostRequestHandler(currentSessionAgent)
          .handle(req)
          .then((response) => {
            if (worker !== w || pendingHostRequest !== pending) return;
            pendingHostRequest = null;
            logAgent("response", response.slice(0, 120));
            w.postMessage({ type: "hostAnswer", generation, id, response } satisfies WorkerInbound);
            deps.hostAnswered?.(req);
          })
          .catch((e) => {
            if (worker !== w || pendingHostRequest !== pending) return;
            pendingHostRequest = null;
            logAgent("response", `agent error: ${String(e)}`);
            w.postMessage({
              type: "hostAnswer",
              generation,
              id,
              response: "",
            } satisfies WorkerInbound);
          });
      },
      // The worker abandoned a suspended interaction (reenter, superseded
      // request): resolve the prompt widgets its in-flight request opened so
      // the UI stops waiting on an answer that is no longer consumed.
      interactionCancelled: (msg) => {
        if (pendingHostRequest?.generation !== msg.generation || pendingHostRequest.id !== msg.id)
          return;
        abandonHostRequest();
        deps.cancelPrompt();
      },
      frame: (msg) => {
        state.inputEnabled = msg.inputEnabled;
        state.inputReady = msg.inputReady;
        state.holdToMove = msg.holdToMove;
        state.menuAvailable = msg.menuAvailable === true;
        state.pcClickWalkReady = msg.pcClickWalkReady === true;
        state.pcModalClickToken = msg.pcModalClickToken;
        publishText(msg.text, (msg.modal as ModalKind | null) ?? null, msg.textMode);
        latestFrame = {
          visual: msg.visual,
          priority: msg.priority,
          text: msg.text,
          windowOverlay: msg.windowOverlay,
          picRow: msg.picRow,
          statusBar: msg.statusBar,
          ...(msg.gadgets ? { gadgets: msg.gadgets } : {}),
          ...(msg.menu ? { menu: msg.menu } : {}),
          cycle: msg.cycle,
          patchGeneration: msg.patchGeneration,
        };
        // Armed debug channels ride the frame; absence clears the mirror so a
        // disarmed channel never leaves stale data in the inspector.
        if (msg.ownership) latestFrame.ownership = msg.ownership;
        else delete latestFrame.ownership;
        if (msg.objects) latestFrame.objects = msg.objects;
        else delete latestFrame.objects;
        if (msg.picVisual && msg.picPriority) {
          latestFrame.picVisual = msg.picVisual;
          latestFrame.picPriority = msg.picPriority;
        } else {
          delete latestFrame.picVisual;
          delete latestFrame.picPriority;
        }
        if (msg.preview) latestFrame.preview = msg.preview;
        else delete latestFrame.preview;
        if (msg.display) latestFrame.display = msg.display;
        if (msg.region) latestFrame.region = msg.region;
        if (msg.cel) latestFrame.cel = msg.cel;
        state.pcDisplay = msg.display ?? "ega";
        state.amigaRegion = msg.region ?? "ntsc";
        hook.pcDisplay = state.pcDisplay;
        state.debugObjects = msg.objects ?? [];
        // The show.obj notice arms the preview identity; the frame's modal
        // field is authoritative for dismissal.
        if (msg.modal !== "showObj") state.showObjView = null;
        onFrame(latestFrame);
        // Counted once the frame is presented; the probe canvas is painted on
        // the next animation frame, so a pixel probe waits for one of its own.
        hook.frame++;
        publishHook();
      },
      controls: (msg) => {
        state.controls = msg.controls;
      },
      inputEdit: (msg) => {
        // The player can type again before an earlier parser update reaches the page.
        if (msg.revision !== hostEditRevision) return;
        state.gameEdit = { text: msg.text };
      },
      print: (msg) => logAgent("log", `print: ${msg.text}`),
      status: (msg) => {
        state.status = msg.text;
      },
      shake: (msg) => {
        state.shake = msg.shake;
      },
      soundEnabled: (msg) => {
        state.soundMuted = !msg.enabled;
        options.audio?.setMuted(state.soundMuted);
      },
      sound: () => {
        state.soundPlaying = true;
      },
      soundOutput: (msg) => bindWorkerSoundStream(soundEpoch)?.output(msg.output),
      soundTick: (msg) => {
        const audio = bindWorkerSoundStream(soundEpoch);
        if (audio) {
          deliverSoundTick(audio, {
            ...msg,
            stream: {
              namespace: msg.stream.namespace,
              epoch: soundEpoch,
              generation: msg.stream.generation,
            },
          });
        }
        if (msg.complete) state.soundPlaying = false;
      },
      soundPaused: (msg) => setWorkerAudioPause(msg.paused),
      stopSound: () => {
        state.soundPlaying = false;
        options.audio?.finishSound();
      },
      autosave: (msg) => deps.handleAutosave(msg),
      // The always-on recording's transport unit: commit it, then free the
      // worker's in-flight credit. An uncommitted batch stays un-acked and
      // the worker resends it — storage trouble stalls, never drops, the tape.
      historyBatch: (msg) => {
        void deps
          .handleHistoryBatch(msg)
          .then((committed) => {
            if (committed)
              w.postMessage({
                type: "historyAck",
                epoch: msg.epoch,
                batch: msg.batch.batch,
              } satisfies WorkerInbound);
          })
          .catch(() => {});
      },
      flushed: (msg) => deps.handleFlushed(msg),
      restored: (msg) => deps.handleRestored(msg),
      // The patch flow resynchronizes through the following reenter + frame;
      // this tick just invalidates scans of the booted resources (the map).
      metadataPatched: () => {
        state.patchTick++;
      },
      // A patch's install acknowledgement: settles the transaction awaiting
      // it. Every install is awaited; should a refusal ever arrive for none,
      // the running game still lacks bytes storage may hold, so nothing may
      // write its files back until it reloads.
      patched: (msg) => {
        if (patchWaiters.settlePatched(msg)) return;
        const game = options.getBootedGame();
        const refused = msg.error !== undefined || msg.resources.some(({ hint }) => hint === null);
        if (refused && game && markBehindStorage(game)) options.onBehindStorage?.();
      },
      log: (msg) => logAgent("log", msg.text),
      quit: () => deps.gameQuit(),
      replay: (msg) => {
        const replayDriver = deps.getReplayDriver();
        if (!replayDriver) return;
        const obs = msg.observation;
        if (
          typeof obs.sessionId === "number" &&
          obs.sessionId !== 0 &&
          obs.sessionId !== options.getActiveWalkthroughSession()
        ) {
          return;
        }
        replayDriver.latest = obs;
        state.inputReady = true;
        state.inputEnabled = obs.state.inputEnabled;
        state.modal = (obs.state.modalKind as ModalKind | null) ?? null;
        // Lean observations carry no rows; frame messages keep the surface fresh.
        if (obs.rows.length > 0) {
          state.rows = obs.rows;
          hook.rows = obs.rows;
        }
        hook.modal = state.modal;
        hook.cycle = obs.cycle;
        hook.room = obs.state.room;
        hook.egoX = obs.state.egoX;
        hook.egoY = obs.state.egoY;
        publishHook();
        for (const listener of observationListeners) listener(replayDriver.latest);
        // Replay observations also arrive unprompted (id null) on every
        // blocked tick; only a real request id may settle a pending query.
        if (msg.id !== null) workerQueries.resolveQuery(msg.id, replayDriver.latest);
      },
      trace: (msg) => {
        // A new stream epoch means the worker dropped or reset its queue —
        // discard what a replaced session left rather than stitching streams.
        if (msg.epoch !== traceEpochSeen) {
          traceEpochSeen = msg.epoch;
          state.debugTrace = [];
          state.debugTraceDropped = 0;
        }
        state.debugTrace.push(...msg.records);
        if (state.debugTrace.length > 4000)
          state.debugTrace.splice(0, state.debugTrace.length - 4000);
        state.debugTraceDropped += msg.dropped;
        w.postMessage({
          type: "traceAck",
          epoch: msg.epoch,
          batch: msg.batch,
        } satisfies WorkerInbound);
      },
      // show.obj carries the one datum frame.modal lacks: which view the
      // modal previews. The exploded layers need it to keep the preview
      // visible as its own layer.
      showObj: (msg) => {
        state.showObjView = msg.viewNum;
      },
      cycle: (msg) => {
        hook.cycle = msg.cycle;
        hook.room = msg.room;
        hook.egoX = msg.egoX;
        hook.egoY = msg.egoY;
        if (typeof window !== "undefined") window.__AGI_TEXT__ = hook;
        deps.gameStopped?.(null);
        deps.observeCycle?.(msg);
      },
      roomTransition: (msg) => {
        // The world map's raw observations. Superseded sessions are already
        // dropped by the sessionId ingress filter; a replaced worker's late
        // traffic never reaches this handler.
        hook.room = msg.to;
        const generation = state.roomGeneration;
        if (generation?.room === msg.to && !generation.busy && !generation.error)
          state.roomGeneration = null;
        publishHook();
        state.roomJournal.push(msg);
        deps.observeRoom?.(msg);
        if (state.roomJournal.length > 4000)
          state.roomJournal.splice(0, state.roomJournal.length - 4000);
      },
      booted: (msg) => {
        deps.projectBooted?.(msg);
        const booted = options.getBootedGame();
        // The resume pointer moves only to the physical address the booted
        // game bound — a superseded boot's acknowledgement cannot arrive
        // (a replaced worker's messages never land), so the game in the
        // slot is the one this worker boots.
        const locator = booted !== null ? (resolveProgressTarget(booted)?.locator ?? null) : null;
        if (locator !== null) {
          try {
            writeResumePointer(localStorage, locator);
          } catch {
            /* Playback can continue without browser storage. */
          }
        }
        state.phase = "running";
        state.genesisShowreel = null;
        state.error = "";
        // The worker reports the profile it detected from the shipped files.
        const profile = typeof msg.profile === "string" ? msg.profile : null;
        state.profile = profile;
        hook.profile = profile;
        state.profileKind = msg.kind ?? null;
        hook.profileKind = msg.kind ?? null;
        // The sound mode stays the player's PC chip preference: Amiga and
        // IIgs editions render by event kind, and the header derives their
        // fixed family from the profile (`soundFamily`), so the preference
        // survives them.
        publishHook();
      },
      error: (msg) => {
        if (deps.handleRecoveryError?.(msg.message)) return;
        // The screen stays, with a notice that offers the way on.
        const stopped = msg.unbuiltRoom !== undefined || msg.fault !== undefined;
        if (stopped && state.phase === "running" && deps.gameStopped) {
          deps.gameStopped(msg);
          return;
        }
        state.error =
          state.phase === "running"
            ? gameStoppedText(msg.message, options.getBootedGame()?.title)
            : msg.message;
        state.phase = "error";
        state.genesisShowreel = null;
      },
    };
    worker = w;
    w.onerror = (event: ErrorEvent) => {
      if (worker !== w) return;
      const message = event.message || "The game worker stopped.";
      if (deps.handleRecoveryError?.(message)) return;
      state.phase = "error";
      state.genesisShowreel = null;
      state.error = message;
    };
    // The replacement boundary: the previous run's sound-pause holds die
    // with it; this worker's own soundPaused/debugAudio messages re-arm them.
    setWorkerAudioPause(false);
    setDebugAudioPause(false);
    // A fresh worker boots with every debug channel disarmed; re-arm the set
    // the UI still expects so a game switch never silently blanks the dock.
    w.postMessage({
      type: "debug",
      channels: { ...state.debugChannels },
    } satisfies WorkerInbound);
    w.onmessage = (ev: MessageEvent) => {
      // A replaced worker's messages never land here.
      if (worker !== w) return;
      const game = options.getBootedGame();
      if (
        (game?.removed || game?.behindStorage) &&
        deps.handleRecoveryError?.("The saved progress's project changed during recovery.")
      )
        return;
      // Ingress validation for whatever structured clone delivered: unknown
      // or malformed messages drop instead of reaching a handler.
      const data = ev.data;
      if (
        !data ||
        typeof data !== "object" ||
        typeof data.type !== "string" ||
        !(data.type in handlers)
      ) {
        return;
      }
      const msg = data as WorkerOutbound;
      const sessionId = "sessionId" in msg ? msg.sessionId : undefined;
      if (
        typeof sessionId === "number" &&
        sessionId > 0 &&
        sessionId !== options.getActiveWalkthroughSession()
      ) {
        return;
      }
      const handler = handlers[msg.type] as (m: WorkerOutbound) => void;
      handler(msg);
    };
  }

  /**
   * Ask the worker a question and await its reply. The request type fixes the
   * reply member and the payload shape the promise settles with
   * (WorkerQueryPayload), so a caller cannot await the wrong message.
   * Queries are answered between cycles and work while the interpreter is
   * paused, which is the whole point: the agent inspects a frozen game.
   */
  function query<K extends WorkerQueryType>(
    type: K,
    extra: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<WorkerQueryPayload[K]> {
    const effectiveTimeout =
      timeoutMs ??
      (type === "replayAdvance"
        ? Math.max(20_000, Math.ceil(Number(extra["ticks"] ?? 0) / 2))
        : 5000);
    return workerQueries.query<WorkerQueryPayload[K]>(() => worker, type, extra, effectiveTimeout);
  }

  return {
    deps,
    getWorker: () => worker,
    getLatestFrame: () => latestFrame,
    sendEdit,
    clearShake,
    spawnWorker,
    terminateWorker,
    wireWorker,
    query,
    awaitPatched: patchWaiters.awaitPatched,
    drainPendingQueries,
    publishText,
    publishHook,
  };
}

export type WorkerLink = ReturnType<typeof useWorkerLink>;
