/**
 * The worker's inbound message dispatch — the body of the worker's
 * `onmessage`, extracted so Node tests can drive the real handlers with a
 * fake-port context. engine.worker.ts owns the ports that stamp sessionId
 * and suppress presentation while seeking; this module only sees ctx.
 */
import { appearanceForProfile, loadAppearance } from "../render/appearance.ts";
import { detectProfile } from "../../../src/runtime/profile.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import { openContainer } from "../../../src/container/container.ts";
import { Engine } from "../../../src/runtime/engine.ts";
import { resourceCacheHint } from "../../../src/agent/authoringState.ts";
import { base64ToBytes, bytesToBase64 } from "../../../src/crypto.ts";
import { AUTOSAVE_INTERVAL_MS } from "./autosave.ts";
import { createWorkerContext, type WorkerContext } from "./context.ts";
import { createEngineHost } from "./host.ts";
import { detachedEngine } from "./roomLaunch.ts";
import { replaceRun, detachedHost, type PreparedRun } from "./runSession.ts";
import { readHostRngState } from "../../../src/runtime/rng.ts";
import { controllerDemand, ensureDebugController } from "./debugLoader.ts";
import type { BootMessage, WorkerControl, WorkerInbound } from "./workerProtocol.ts";
import { gameStuck, prepareCreateProgress, returnToPlay } from "./resumePoint.ts";
import { interpreterFailed, UnbuiltRoomError } from "./gameStop.ts";

/** Return to Play on the committed files without replacing or stopping the visit. */
function projectCheckpoint(ctx: WorkerContext) {
  const { engine, progress } = ctx.run;
  if (!engine) return null;
  let play = ctx;
  try {
    if (progress.mode === "create") {
      if (progress.stuck || progress.stopped) return null;
      if (progress.returnPoint.image !== undefined) {
        play = createWorkerContext({ control() {}, presentation() {}, now: ctx.ports.now });
        play.host = createEngineHost(play);
        play.boot = { ...ctx.boot };
        play.run.progress = structuredClone(progress);
        play.run.engine = detachedEngine(engine, engine.containerFiles, engine.profile, play.host);
        play.fns.historyResume = () => {};
        play.fns.autosave = () => false;
        play.livePause = true;
        returnToPlay(play);
      }
    }
    const { cycle, autosave } = play.run;
    if (
      cycle.stopped ||
      cycle.cycleCount === autosave.heldCycle ||
      gameStuck(play) ||
      play.run.engine!.readLeanState().terminated
    )
      return null;
    return {
      boot: play.fns.historySnapshot(),
      cycle: cycle.cycleCount,
      room: play.run.engine!.vars[0]!,
    };
  } catch {
    // The stored position and every outstanding history batch can still travel.
    return null;
  }
}

/**
 * Replay the messages the gate held while the controller module loaded —
 * in arrival order, demand first — through the normal dispatch.
 */
function drainDebugQueue(ctx: WorkerContext): void {
  const pending = ctx.debuggerLoader.queue;
  ctx.debuggerLoader.queue = [];
  for (const msg of pending) onWorkerMessage(ctx, msg);
}

/**
 * Whether an inbound must wait on the controller's one-shot lazy load:
 * every `debug*` command demands it — and kicks the import off — while
 * everything else queues only behind an in-flight load. A settled failure
 * falls through to the inert hooks, which refuse explicitly.
 */
function debugLoadGate(ctx: WorkerContext, msg: WorkerInbound): boolean {
  const loader = ctx.debuggerLoader;
  if (loader.installed) return false;
  if (loader.failed) return false;
  if (loader.loading === null && !controllerDemand(msg)) return false;
  if (loader.loading === null) {
    void ensureDebugController(ctx).then(() => drainDebugQueue(ctx));
  }
  loader.queue.push(msg);
  return true;
}

export function onWorkerMessage(ctx: WorkerContext, msg: WorkerInbound): void {
  if (msg.type === "inspectGame") {
    void import("../library/gameInspection.ts").then(
      ({ inspectGame }) =>
        inspectGame(msg).then(
          (result) => ctx.ports.control({ type: "gameInspection", result }, [result.rgba.buffer]),
          (error: unknown) =>
            ctx.ports.control({
              type: "gameInspectionError",
              error: error instanceof Error ? error.message : String(error),
            }),
        ),
      (error: unknown) =>
        ctx.ports.control({
          type: "gameInspectionError",
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    return;
  }
  if (ctx.appearanceLoading) {
    ctx.appearanceLoading.queue.push(msg);
    return;
  }
  if (msg.type === "boot") {
    try {
      const files = new Map(Object.entries(msg.files));
      const profile = detectProfile(files, msg.profile);
      if (
        (profile.presentation === "amiga" || profile.presentation === "iigs") &&
        appearanceForProfile(profile.id, files).layout !== profile.presentation
      ) {
        const pending = { queue: [msg] };
        ctx.appearanceLoading = pending;
        void loadAppearance(profile.id, files)
          .then(() => {
            ctx.appearanceLoading = undefined;
            for (const held of pending.queue) onWorkerMessage(ctx, held);
          })
          .catch(() => {
            ctx.appearanceLoading = undefined;
            ctx.ports.control({
              type: "error",
              message:
                "This game's screen could not load. Check your connection, then reload the page.",
            });
          });
        return;
      }
    } catch (error) {
      ctx.ports.control({ type: "error", message: String(error) });
      return;
    }
  }
  if (msg.type === "playOwner") {
    const epoch = msg.epoch ?? ctx.run.owner.epoch;
    if (
      !Number.isSafeInteger(epoch) ||
      epoch < ctx.run.owner.epoch ||
      !Number.isSafeInteger(msg.generation) ||
      msg.generation < 0 ||
      (epoch === ctx.run.owner.epoch && msg.generation < ctx.run.owner.generation)
    )
      return;
    if (!msg.active) ctx.fns.onJoystick({ type: "joystick", sample: null });
    ctx.run.owner.active = msg.active;
    ctx.run.owner.generation = msg.generation;
    ctx.run.owner.epoch = epoch;
    if (msg.active) {
      const answers = ctx.run.owner.answers;
      ctx.run.owner.answers = [];
      for (const answer of answers) ctx.fns.onHostAnswer({ type: "hostAnswer", ...answer });
    }
    return;
  }
  const loader = ctx.projectLoader;
  if (
    loader.loading !== null ||
    (((msg.type === "boot" && msg.projectMode === "create") || msg.type === "projectCreate") &&
      !loader.installed)
  ) {
    loader.queue.push(msg);
    if (loader.loading === null) {
      loader.loading = import("./projectAdmission.ts")
        .then(
          ({
            createProjectAdmission,
            projectAdmissionIdentity,
            enterProjectCreate,
            prepareProjectAdmissionReplacement,
            prepareProjectBoot,
          }) => {
            Object.assign(
              ctx.fns,
              createProjectAdmission(ctx, { lane: () => ctx.run.projectAdmission }),
            );
            loader.prepareBoot = (engine, boot) => prepareProjectBoot(ctx, engine, boot);
            loader.identity = () => projectAdmissionIdentity(ctx, ctx.run.projectAdmission);
            loader.prepareReplacement = (engine, project) =>
              prepareProjectAdmissionReplacement(ctx, engine, project);
            loader.enterCreate = (request) => enterProjectCreate(ctx, request);
            loader.installed = true;
          },
        )
        .catch((error: unknown) => {
          ctx.ports.control({
            type: "error",
            message: `Project admission failed to load: ${String(error)}`,
          });
          loader.queue = [];
        })
        .finally(() => {
          loader.loading = null;
          const pending = loader.queue;
          loader.queue = [];
          for (const held of pending) onWorkerMessage(ctx, held);
        });
    }
    return;
  }
  if (msg.type === "projectCreate") {
    loader.enterCreate!(msg);
    return;
  }
  if (msg.type === "imageEgoPreview") {
    const lane = ctx.run.projectAdmission;
    if (lane === null || lane.engine !== ctx.run.engine || lane.runToken !== msg.runToken) return;
    const serial = (ctx.imagePreviewSerial ?? 0) + 1;
    ctx.imagePreviewSerial = serial;
    ctx.imageEgoPreview = undefined;
    ctx.imagePreviewEngine = undefined;
    if (msg.bytes === null) {
      ctx.fns.postFrame();
      return;
    }
    void import("./imageEgoPreview.ts")
      .then(({ createImageEgoPreview }) => {
        if (
          ctx.run.projectAdmission !== lane ||
          ctx.run.engine !== lane.engine ||
          ctx.imagePreviewSerial !== serial
        )
          return;
        ctx.imagePreviewEngine = lane.engine;
        ctx.imageEgoPreview = createImageEgoPreview(
          lane.engine,
          msg.bytes!,
          ctx.run.cycle.cycleCount,
        );
        ctx.fns.postFrame();
      })
      .catch(() => {
        /* Invalid previews leave the game presentation intact. */
      });
    return;
  }
  if (debugLoadGate(ctx, msg)) return;
  // Even an edit refused by the current mode has crossed the link. A later
  // parser update can describe what the engine kept at that point.
  if (msg.type === "edit" && msg.revision !== undefined) ctx.hostEditRevision = msg.revision;
  const control = ctx.ports.control;
  try {
    if (msg.type === "pause") {
      ctx.fns.historyRecord({ kind: "pause", paused: msg.paused === true });
      ctx.fns.onPause(msg);
      // Parking the session seals the recording's tail: the history
      // transport's open covers the moment play stopped.
      if (msg.paused === true) ctx.fns.historyFlush("pause");
      return;
    }
    if (msg.type === "hostAnswer") {
      ctx.fns.onHostAnswer(msg);
      return;
    }
    if (msg.type === "historyAck") {
      ctx.fns.onHistoryAck(msg);
      return;
    }
    if (msg.type === "historyRetry") {
      ctx.fns.onHistoryRetry();
      return;
    }
    if (msg.type === "historyViewStart") {
      ctx.fns.onHistoryViewStart(msg);
      return;
    }
    if (msg.type === "historyViewSeek") {
      ctx.fns.onHistoryViewSeek(msg);
      return;
    }
    if (msg.type === "historyViewAdvance") {
      ctx.fns.onHistoryViewAdvance(msg);
      return;
    }
    if (msg.type === "historyViewEnd") {
      ctx.fns.onHistoryViewEnd();
      return;
    }
    if (msg.type === "historyViewTake") {
      ctx.fns.onHistoryViewTake(msg);
      return;
    }
    if (msg.type === "historyRetain") {
      ctx.fns.onHistoryRetain(msg);
      return;
    }
    if (msg.type === "historyRecover") {
      const { progress, owner, engine } = ctx.run;
      control({
        writerGeneration: owner.generation,
        noPlayPosition: progress.mode === "create" && !progress.returnPoint.image,
        type: "historyRecovery",
        id: msg.id,
        batches: [...ctx.history.sent, ...ctx.history.queue.map((entry) => entry.batch)],
        profile: engine?.profile.id,
        ...(projectCheckpoint(ctx) ?? { boot: null, cycle: 0, room: 0 }),
      });
      return;
    }
    if (msg.type === "historyEnd") {
      // The end marker posts now, but the reply holds until every batch is
      // acked — the host destroys the worker when the query settles, so a
      // reply sent early would strand a tail still owed a commit.
      ctx.fns.onHistoryEnd(msg);
      return;
    }
    if (msg.type === "historyViewRestore") {
      ctx.fns.onHistoryViewRestore(msg);
      return;
    }
    // While the history transport owns the session, player input is a
    // transport command — it never reaches the parked engine's queues.
    if (
      ctx.view.recording !== null &&
      (msg.type === "key" ||
        msg.type === "click" ||
        msg.type === "direction" ||
        msg.type === "input" ||
        msg.type === "edit" ||
        msg.type === "dismissPrint" ||
        msg.type === "pcModalClick")
    )
      return;
    if (msg.type === "replayAdvance") {
      ctx.fns.onReplayAdvance(msg);
      return;
    }
    if (msg.type === "replayPause") {
      ctx.fns.onReplayPause(msg);
      return;
    }
    if (msg.type === "replaySnapshot") {
      ctx.fns.onReplaySnapshot(msg);
      return;
    }
    if (msg.type === "replayRestore") {
      ctx.fns.onReplayRestore(msg);
      return;
    }
    if (msg.type === "renderFrame") {
      ctx.fns.onRenderFrame();
      return;
    }
    if (msg.type === "frames") {
      ctx.fns.onFrames(msg);
      return;
    }
    if (msg.type === "state") {
      control({
        type: "engineState",
        id: msg.id,
        state: ctx.run.engine
          ? {
              ...ctx.run.engine.readState(),
              runtime: { paused: ctx.run.cycle.paused, cycle: ctx.run.cycle.cycleCount },
            }
          : null,
      });
      return;
    }
    if (msg.type === "objects") {
      control({
        type: "objects",
        id: msg.id,
        objects: ctx.run.engine ? ctx.run.engine.readObjects() : [],
      });
      return;
    }
    if (msg.type === "debug") {
      ctx.fns.onDebug(msg);
      return;
    }
    if (msg.type === "debugWrite") {
      // While the execution controller owns the run, the legacy direct
      // write is refused: mutation goes through the atomic debugSetValues
      // path, which publishes a fresh pinned stop instead.
      if (ctx.fns.debugAttached()) {
        control({
          type: "debugWritten",
          id: msg.id,
          error: "debugWrite is disabled while the debugger owns execution; use debugSetValues.",
        });
        return;
      }
      ctx.fns.historyRecord({
        kind: "debugWrite",
        vars: msg.vars ?? [],
        flags: msg.flags ?? [],
      });
      ctx.fns.onDebugWrite(msg);
      return;
    }
    if (msg.type === "debugAttach") {
      ctx.fns.onDebugAttach(msg);
      return;
    }
    if (msg.type === "debugDetach") {
      ctx.fns.onDebugDetach(msg);
      return;
    }
    if (msg.type === "debugConfigure") {
      ctx.fns.onDebugConfigure(msg);
      return;
    }
    if (msg.type === "debugPause") {
      ctx.fns.onDebugPause(msg);
      return;
    }
    if (msg.type === "debugResume") {
      ctx.fns.onDebugResume(msg);
      return;
    }
    if (msg.type === "debugRunTo") {
      ctx.fns.onDebugRunTo(msg);
      return;
    }
    if (msg.type === "debugInspect") {
      ctx.fns.onDebugInspect(msg);
      return;
    }
    if (msg.type === "debugEvaluate") {
      ctx.fns.onDebugEvaluate(msg);
      return;
    }
    if (msg.type === "debugSetValues") {
      ctx.fns.onDebugSetValues(msg);
      return;
    }
    if (msg.type === "debugEvents") {
      ctx.fns.onDebugEvents(msg);
      return;
    }
    if (msg.type === "debugTrace") {
      ctx.fns.onDebugTrace(msg);
      return;
    }
    if (msg.type === "previewUpdate") {
      // The play-preview lane's own transaction: a complete candidate,
      // staged detached and committed at a strict idle boundary — never a
      // patch, never a metadata patch, never a reset. Every context that
      // did not grant the lane gets an explicit refused result.
      ctx.fns.onPreviewUpdate(msg);
      return;
    }
    if (msg.type === "previewUpdateStatus") {
      ctx.fns.onPreviewStatus(msg);
      return;
    }
    if (msg.type === "traceAck") {
      ctx.fns.onTraceAck(msg);
      return;
    }
    if (msg.type === "checkpoint") {
      ctx.fns.onCheckpoint(msg);
      return;
    }
    if (msg.type === "startRecording") {
      ctx.fns.onStartRecording(msg);
      return;
    }
    if (msg.type === "stopRecording") {
      ctx.fns.onStopRecording(msg);
      return;
    }
    if (msg.type === "cancelRecording") {
      ctx.fns.onCancelRecording();
      return;
    }
    if (msg.type === "exportFiles") {
      // Explicit local downloads work even while a print window is open.
      const files: Record<string, Uint8Array> | null = ctx.run.engine ? {} : null;
      if (files && ctx.run.engine) {
        for (const [name, bytes] of ctx.run.engine.containerFiles) files[name] = bytes.slice();
        if (ctx.boot.authoredWords) files["WORDS.TOK"] = ctx.boot.authoredWords;
      }
      control({ type: "exportFiles", id: msg.id, files });
      return;
    }
    if (msg.type === "exportSav") {
      const generation = ctx.run.generation;
      const engine = ctx.run.engine;
      void import("./savFiles.ts")
        .then(({ handleExportSav }) => handleExportSav(ctx, msg, generation, engine))
        .catch((error: unknown) => {
          control({
            type: "savExported",
            id: msg.id,
            bytes: null,
            error: `Save export could not load: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
      return;
    }
    if (msg.type === "importSav") {
      const generation = ctx.run.generation;
      const engine = ctx.run.engine;
      void import("./savFiles.ts")
        .then(({ handleImportSav }) => handleImportSav(ctx, msg, generation, engine))
        .catch((error: unknown) => {
          control({
            type: "savImported",
            id: msg.id,
            ok: false,
            error: `Save import could not load: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
      return;
    }
    if (msg.type === "reenter") {
      ctx.fns.onReenter(msg);
      return;
    }
    if (msg.type === "playHere") {
      ctx.fns.onPlayHere(msg);
      return;
    }
    if (msg.type === "boot") {
      const boot: BootMessage = msg;
      const replay = Number.isInteger(boot.replaySeed) ? { tick: 0, revision: 0 } : null;
      const files = new Map<string, Uint8Array>(Object.entries(boot.files));
      const dictionary = new Map<string, number>(boot.words);
      const facade = detachedHost(ctx, boot.soundDevice === 0 ? 0 : 1);
      const engine = new Engine(
        openContainer(files, boot.profile ? { profile: boot.profile } : {}),
        facade.host,
        dictionary,
        {
          ...(boot.profile ? { profile: boot.profile } : {}),
          amigaRegion: boot.amigaRegion ?? "ntsc",
          ...(boot.pcDisplay ? { pcDisplay: boot.pcDisplay } : {}),
          ...(boot.adoptDeclaredScriptSize === true ? { adoptDeclaredScriptSize: true } : {}),
          legacyRoomMemory: boot.legacyRoomMemory === true,
        },
      );
      engine.flags[9] = 1;
      // Amiga boots wait at the command boundary above; resolve player fonts for this engine too.
      void loadAppearance(engine.profile.id, engine.containerFiles);
      let restored: Extract<WorkerControl, { type: "restored" }> | undefined;
      if (boot.restoreImage) {
        try {
          engine.restoreImage(base64ToBytes(boot.restoreImage));
          engine.restoreMenuState(boot.restoreMenus);
          const state = engine.readState();
          restored = {
            type: "restored",
            ok: true,
            room: state.room,
            egoX: state.egoX,
            egoY: state.egoY,
          };
        } catch (cause) {
          restored = { type: "restored", ok: false, message: String(cause) };
        }
      }
      const admission =
        boot.projectMode === "create" ? loader.prepareBoot?.(engine, boot) : undefined;
      // Lazy zero-state startup: docs/fidelity.md, "Host RNG policy".
      const rng = replay
        ? {
            word: boot.replaySeed! & 0xffff,
            policy:
              boot.replayRngVersion === 2
                ? { kind: "sequence" as const, next: boot.replaySeed! & 0xffff, cursor: 0 }
                : { kind: "external" as const },
          }
        : boot.restoreRng === undefined
          ? { word: (boot.rngSeed ?? 0) & 0xffff, policy: { kind: "external" as const } }
          : readHostRngState(boot.restoreRng);
      const prepared: PreparedRun = {
        engine,
        dictionary,
        admission: admission?.lane ?? null,
        project: admission?.project,
        rng,
        replay: {
          ...ctx.replay,
          currentSessionId: typeof boot.sessionId === "number" ? boot.sessionId : 0,
          replay,
          rngVersion: boot.replayRngVersion ?? 1,
          lastReplaySeed: replay ? boot.replaySeed! : null,
          reseeds: [],
          reseedCursor: 0,
          historyReplay: false,
          snapshots: new Map(),
          replayRequest: null,
          isSeeking: false,
        },
        activate: facade.activate,
        paused: false,
        settings: {
          authorRooms: boot.authorRooms === true,
          createAllowed: true,
          selectedSoundDevice: boot.soundDevice === 0 ? 0 : 1,
        },
        autosave: {
          autosaveIntervalMs: Number(boot.autosaveMs ?? AUTOSAVE_INTERVAL_MS),
          autosaveFiles: boot.autosaveFiles === true,
        },
      };
      if ((boot.progressMode ?? (boot.projectMode === "create" ? "create" : "play")) === "create")
        prepared.progress = prepareCreateProgress(ctx, prepared);
      // A boot starts a new game, and the page clears its pause holds with it.
      ctx.livePause = false;
      replaceRun(ctx, "boot", prepared);
      if (restored) control(restored);
      ctx.fns.setKeyWaiting(engine.awaitingKey);
      // The always-on recording opens its segment once the engine is
      // restored: the boot record carries the image the session resumed
      // from.
      ctx.fns.historyBoot(boot);
      if (boot.joystick !== undefined && boot.joystick !== null)
        ctx.fns.onJoystick({ type: "joystick", sample: boot.joystick });
      if (!ctx.replay.replay) ctx.fns.startTimers();
      control({
        type: "booted",
        profile: engine.profile.id,
        kind: engine.profileKind,
        ...(ctx.run.projectAdmission !== null
          ? {
              projectAdmission: {
                runToken: ctx.run.projectAdmission.runToken,
                identity: loader.identity!()!,
              },
            }
          : {}),
      });
      ctx.fns.postReplay(null);
      return;
    }
    if (msg.type === "exitReplay") {
      ctx.fns.onExitReplay();
      return;
    }
    if (msg.type === "resetReplay") {
      ctx.fns.onResetReplay(msg);
      return;
    }
    if (msg.type === "flush") {
      ctx.fns.onFlush(msg);
      return;
    }
    if (msg.type === "patchMetadata") {
      if (!ctx.run.engine) return;
      const files = msg.files;
      if (ctx.run.recording.recording && (files["WORDS.TOK"] || files["OBJECT"]))
        ctx.run.recording.recording.tainted = "Game resources changed during recording.";
      const words = files["WORDS.TOK"] ? new Uint8Array(files["WORDS.TOK"]) : undefined;
      const objects = files["OBJECT"] ? new Uint8Array(files["OBJECT"]) : undefined;
      const tests = files["TESTS.JSON"] ? new Uint8Array(files["TESTS.JSON"]) : undefined;
      // A pinned debug stop or an armed parked pass has no patchable
      // boundary: refuse rather than dropping the stop for a patch that
      // cannot apply. Resume or detach first.
      if (ctx.fns.debugCaptureBlocked())
        throw new Error("Cannot patch metadata while execution is stopped or parked mid-cycle.");
      // Validate the dictionary before changing either the container or parser.
      const entries = words ? parseWordsTok(words) : undefined;
      ctx.run.engine.patchAuxiliaryFiles({
        ...(words ? { words } : {}),
        ...(objects ? { objects } : {}),
        ...(tests ? { tests } : {}),
      });
      if (entries && words) {
        ctx.boot.liveDictionary.clear();
        for (const { word, id } of entries) ctx.boot.liveDictionary.set(word, id);
        ctx.boot.authoredWords = words;
      }
      ctx.fns.historyRecord({
        kind: "patchMeta",
        ...(words ? { words: bytesToBase64(words) } : {}),
        ...(objects ? { object: bytesToBase64(objects) } : {}),
        ...(tests ? { tests: bytesToBase64(tests) } : {}),
      });
      ctx.fns.debugSessionReplaced();
      control({ type: "metadataPatched" });
      return;
    }
    if (msg.type === "patch") {
      const resources = msg.resources.map(({ kind, num, payload }) => ({
        kind,
        num,
        payload: new Uint8Array(payload),
      }));
      const refused = (patchGen: number, error: string) =>
        control({
          type: "patched",
          resources: resources.map(({ kind, num }) => ({ kind, num, hint: null })),
          patchGen,
          error,
        });
      if (!ctx.run.engine) {
        refused(0, "No game is running.");
        return;
      }
      if (ctx.run.recording.recording)
        ctx.run.recording.recording.tainted = "Game resources changed during recording.";
      // Same refusal: the pinned stop survives a patch that cannot apply.
      if (ctx.fns.debugCaptureBlocked()) {
        refused(
          ctx.run.engine.patchGeneration,
          "Cannot patch resources while execution is stopped or parked mid-cycle.",
        );
        return;
      }
      try {
        // All or none: a refusal leaves every resource on its old bytes.
        ctx.run.engine.patchResources(resources);
      } catch (e) {
        // The ack names the refusal for a caller awaiting it; the rethrow
        // keeps the session error every patch sender has always raised.
        refused(ctx.run.engine.patchGeneration, String(e));
        throw e;
      }
      for (const { kind, num, payload } of resources)
        ctx.fns.historyRecord({
          kind: "patch",
          resource: kind,
          num,
          data: bytesToBase64(payload),
        });
      ctx.fns.debugSessionReplaced();
      control({
        type: "patched",
        resources: resources.map(({ kind, num, payload }) => ({
          kind,
          num,
          hint: resourceCacheHint(payload),
        })),
        patchGen: ctx.run.engine.patchGeneration,
      });
      return;
    }
    if (msg.type === "authoring") {
      // Host-side session state, not an engine input: it lands on the tape
      // after the commit it describes so a later adoption replays to it.
      // An oversized snapshot would fail tape validation on read — drop it
      // rather than poison the stream.
      const snapshot = msg.snapshot;
      const size =
        typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)
          ? (JSON.stringify(snapshot)?.length ?? 0)
          : 0;
      if (size > 0 && size <= 4 * 1024 * 1024)
        ctx.fns.historyRecord({ kind: "authoring", snapshot });
      return;
    }
    if (msg.type === "soundEnabled") {
      if (!ctx.run.engine) return;
      ctx.run.recording.recording?.tape.record(["soundEnabled", msg.enabled ? 1 : 0]);
      ctx.run.engine.setSoundEnabled(msg.enabled);
      ctx.fns.historyRecord({ kind: "sound", enabled: msg.enabled === true });
      ctx.fns.postFrame();
      return;
    }
    if (msg.type === "authorRooms") {
      if (ctx.boot.authorRooms === msg.enabled) return;
      ctx.fns.historyEnd("resume");
      ctx.boot.authorRooms = msg.enabled;
      if (ctx.run.recording.recording)
        ctx.run.recording.recording.tainted = "Room generation changed during recording.";
      ctx.fns.historyResume();
      return;
    }
    if (msg.type === "soundDevice") {
      if (ctx.run.recording.recording)
        ctx.run.recording.recording.tainted = "The sound device changed during recording.";
      const device = msg.device === 0 ? 0 : 1;
      if (device !== ctx.boot.selectedSoundDevice) ctx.run.engine?.stopSound();
      ctx.boot.selectedSoundDevice = device;
      if (ctx.run.engine) ctx.run.engine.vars[22] = device === 0 ? 1 : 3;
      ctx.fns.historyRecord({ kind: "device", device });
      return;
    }
    if (msg.type === "projectPlay") {
      ctx.previewVisitSerial++;
      try {
        const played = returnToPlay(ctx, msg.restart);
        if (msg.id !== undefined)
          control({ type: "projectPlayed", id: msg.id, ok: true, ...played });
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        if (msg.id === undefined) throw cause;
        const origin = cause instanceof Error ? cause.cause : undefined;
        control({
          type: "projectPlayed",
          id: msg.id,
          ok: false,
          reason,
          ...(origin instanceof UnbuiltRoomError ? { unbuiltRoom: origin.room } : {}),
        });
      }
      return;
    }
    if (msg.type === "observeSentences") {
      ctx.run.input.observeSentences = msg.enabled;
      if (!msg.enabled) {
        ctx.run.input.sentence = null;
        ctx.fns.applyTraceChannel();
      }
      return;
    }
    if (msg.type === "input") {
      ctx.fns.onInput(msg);
      return;
    }
    if (msg.type === "edit") {
      ctx.fns.onEdit(msg);
      return;
    }
    if (msg.type === "dismissPrint") {
      ctx.fns.onDismissPrint(msg);
      return;
    }
    if (msg.type === "pcModalClick") {
      ctx.fns.onPcModalClick(msg);
      return;
    }
    if (msg.type === "key") {
      ctx.fns.onKey(msg);
      return;
    }
    if (msg.type === "joystick") {
      ctx.fns.onJoystick(msg);
      return;
    }
    if (msg.type === "click") {
      ctx.fns.onClick(msg);
      return;
    }
    if (msg.type === "menu") {
      ctx.fns.onMenu(msg);
      return;
    }
    if (msg.type === "direction") {
      ctx.fns.onDirection(msg);
      return;
    }
    // A message type with no handler fails typecheck here.
    const unhandled: never = msg;
    void unhandled;
  } catch (e) {
    control(interpreterFailed(ctx, e));
  }
}
