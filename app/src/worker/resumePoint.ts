import { Engine } from "../../../src/runtime/engine.ts";
import { openContainer } from "../../../src/container/container.ts";
import { decodeHostImage, decodeSave } from "../../../src/runtime/persistence.ts";
import { fingerprintMatchesRecorded } from "./releasedHostImage.ts";
import { fnv1a32 } from "../../../src/runtime/hash.ts";
import {
  HISTORY_FINGERPRINT_VERSION,
  historyBootSemantic,
  stampBoot,
  type HistoryBoot,
} from "../../../src/agent/history.ts";
import { base64ToBytes, bytesToBase64 } from "../project/bytes.ts";
import { stageDictionary } from "../../../src/runtime/previewAdmission.ts";
import { prepareRoomLaunch, runRoomLaunch } from "./roomLaunch.ts";
import { detachedHost, replaceRun, type PreparedRun } from "./runSession.ts";
import { newRunSession } from "./runState.ts";
import { configureSessionTiming } from "./session.ts";
import { createHistory } from "./history.ts";
import { commitRoomReentry } from "./hostRequests.ts";
import { roomResourcesChanged } from "./roomChange.ts";
import type { CreateProgress, WorkerContext } from "./context.ts";

/** A Create boot owns its return point before any callback can execute the candidate. */
export function prepareCreateProgress(ctx: WorkerContext, prepared: PreparedRun): CreateProgress {
  const stage: WorkerContext = {
    ...ctx,
    boot: {
      ...ctx.boot,
      ...prepared.settings,
      project: prepared.project,
      liveDictionary: prepared.dictionary ?? new Map(),
      authoredWords: null,
    },
    run: {
      ...newRunSession(ctx.ports.now()),
      engine: prepared.engine,
      rng: structuredClone(prepared.rng),
    },
    fns: { ...ctx.fns, debugCaptureBlocked: () => false },
  };
  configureSessionTiming(stage);
  const returnPoint = createHistory(stage).historySnapshot(true);
  if (!returnPoint) throw new Error("Your game needs a fresh start. Choose Restart.");
  return { mode: "create", returnPoint, cycle: 0, tick: 0, room: prepared.engine.vars[0]! };
}

/**
 * The live game is still exactly its cold start, so a boot record without an
 * image can stand in for it. The engine owns the fact: any restore, host room
 * entry or begun cycle ends it, whichever path installed the engine.
 */
export function runUnstarted(ctx: WorkerContext): boolean {
  const engine = ctx.run.engine;
  return engine !== null && engine.coldStart && !engine.roomEntryPending;
}

/**
 * The page has named a LOGIC that never returns, and its pass still runs: an
 * edit ends the pass before the next poll takes the name back.
 */
export function gameStuck(ctx: WorkerContext): boolean {
  return ctx.run.cycle.repeating.logic !== null && ctx.run.engine?.repeatingLogic != null;
}

/**
 * Create still runs Play's own game: it was stuck, and nothing has ended its pass from outside.
 * A save dialog it opens in Create lists Create's saves, so Play cannot go on from there.
 */
function runsPlayGame(ctx: WorkerContext, progress: CreateProgress): boolean {
  const engine = ctx.run.engine;
  return (
    engine !== null &&
    progress.stuck?.engine === engine &&
    progress.stuck.cut === engine.unendingPassesCut &&
    engine.hostInteraction?.kind !== "saveDialog"
  );
}

/** The live game's moment as the one Play returns to. */
function createProgress(ctx: WorkerContext, moment: HistoryBoot): CreateProgress {
  return {
    mode: "create",
    returnPoint: stampBoot({
      ...moment,
      clock: {
        ...(moment.clock ?? ctx.run.clocks.cycle.snapshot()),
        paused: ctx.run.cycle.paused,
      },
    }),
    cycle: ctx.run.cycle.cycleCount,
    tick: ctx.run.cycle.tickCount,
    room: ctx.run.engine!.vars[0]!,
  };
}

/** A pass that returns after all, while Create is open, ends at a moment Play can go on from. */
export function followStuckGame(ctx: WorkerContext): void {
  const progress = ctx.run.progress;
  if (progress.mode === "play" || !runsPlayGame(ctx, progress)) return;
  const moment = ctx.fns.historySnapshot();
  if (moment) ctx.run.progress = createProgress(ctx, moment);
}

export function enterCreateRun(ctx: WorkerContext): void {
  if (ctx.run.progress.mode === "create") return;
  const engine = ctx.run.engine;
  if (
    !engine ||
    ctx.run.hostRequests.hostRequestOutstanding ||
    (engine.hostInteractionPending && !engine.awaitingKey)
  )
    throw new Error("Finish the game's question, then open Create.");
  // Before the first LOGIC pass of a cold boot the game is at its start, in no room yet. That
  // moment keeps no image, as a Create boot does, so a visit offers Restart rather than Back to
  // Room 0.
  const unstarted = runUnstarted(ctx);
  // A pass that never returns stays out of its moment, as an edit would leave it.
  const stuck = gameStuck(ctx);
  const returnPoint = ctx.fns.historySnapshot(unstarted, !unstarted, stuck);
  let progress: CreateProgress;
  if (returnPoint) {
    ctx.fns.autosave(true);
    progress = createProgress(ctx, returnPoint);
  } else {
    if (!stuck) throw new Error("Continue the game, then open Create.");
    // A text screen or a window left up keeps no moment, and this game cannot go on to one.
    progress = prepareCreateProgress(ctx, {
      ...prepareRoomLaunch(ctx, { room: 0, beginning: true }),
      admission: null,
      project: ctx.boot.project,
      dictionary: ctx.boot.liveDictionary,
      paused: ctx.run.cycle.paused,
    });
  }
  if (stuck) progress.stuck = { engine, cut: engine.unendingPassesCut };
  ctx.run.progress = progress;
  ctx.run.scratchSlots = {};
  ctx.previewVisitSerial++;
}

/** Adopt the captured continuation on committed files, or an exact historical image. */
export function adoptResumePoint(
  ctx: WorkerContext,
  boot: HistoryBoot,
  options: {
    currentFiles: boolean;
    paused: boolean;
    cycle?: number;
    tick?: number;
    debug?: boolean;
    returnToPlay?: boolean;
    /**
     * Restore the moment on the files it was captured with, then enter its
     * room on the current ones: for a picture whose replay names parts the
     * edited files no longer have, when the room's own parts changed.
     */
    freshEntry?: boolean;
    from?: { segment: string; seq: number; tick: number } | null;
  },
): boolean {
  if (!ctx.run.owner.active) throw new Error("Take back to play this game.");
  const recordedFiles = new Map(
    Object.entries(boot.files).map(([name, data]) => [name, base64ToBytes(data)]),
  );
  const live = options.currentFiles ? ctx.run.engine!.containerFiles : recordedFiles;
  const files = options.freshEntry ? recordedFiles : live;
  const profile = options.currentFiles ? ctx.run.engine!.profile : boot.profile;
  if (
    options.currentFiles &&
    boot.profile !== undefined &&
    boot.profile !== ctx.run.engine!.profile.id
  )
    throw new Error("The interpreter profile changed.");
  const dictionary = options.currentFiles
    ? live.get("WORDS.TOK")
      ? stageDictionary(live.get("WORDS.TOK")!)
      : new Map<string, number>()
    : new Map(boot.dictionary);
  const facade = detachedHost(ctx, boot.soundDevice);
  const container = openContainer(files, profile ? { profile } : {});
  let candidate = new Engine(container, facade.host, dictionary, {
    ...(profile ? { profile } : {}),
    replayBehavior: boot.replayBehavior ?? "1.2.5",
    amigaRegion: boot.amigaRegion ?? "ntsc",
    ...(boot.pcDisplay ? { pcDisplay: boot.pcDisplay } : {}),
    adoptDeclaredScriptSize:
      ctx.boot.adoptDeclaredScriptSize || boot.adoptDeclaredScriptSize === true,
    legacyRoomMemory: ctx.boot.legacyRoomMemory || boot.legacyRoomMemory === true,
  });

  if (options.currentFiles && boot.image !== undefined) {
    const state = decodeSave(decodeHostImage(base64ToBytes(boot.image)).image, candidate.profile);
    const after = openContainer(files, { profile: candidate.profile });
    if (!after.getResource("logic", state.vars[0]!))
      throw new Error(`Room ${state.vars[0]} needs a LOGIC.`);
    // Native replay loads are required even when a later pair discards the resource.
    for (const pair of state.replay) {
      const kind = pair.kind === 1 ? "view" : pair.kind === 3 ? "sound" : null;
      if (kind && !after.getResource(kind, pair.value))
        throw new Error(`${kind.toUpperCase()} ${pair.value} was removed.`);
    }
    for (const num of boot.replay?.viewCache.loaded ?? [])
      if (!after.getResource("view", num)) throw new Error(`VIEW ${num} was removed.`);
    if (boot.replay?.sound && !after.getResource("sound", boot.replay.sound.num))
      throw new Error(`SOUND ${boot.replay.sound.num} was removed.`);
    const old = new Engine(
      openContainer(recordedFiles, { profile: candidate.profile }),
      facade.host,
      new Map(),
      // Inventory comparison only; the recorded files' display does not matter.
      { profile: candidate.profile },
    );
    if (candidate.readState().inventory.length < old.readState().inventory.length)
      throw new Error("OBJECT has fewer items.");
    const before = openContainer(recordedFiles, { profile: candidate.profile });
    for (const entry of state.logicResume) {
      if (
        entry.offset !== 0 &&
        fnv1a32(before.getResource("logic", entry.logic) ?? new Uint8Array()) !==
          fnv1a32(after.getResource("logic", entry.logic) ?? new Uint8Array())
      )
        throw new Error(`LOGIC ${entry.logic} changed after scan.start.`);
    }
  }
  if (options.currentFiles) {
    // A message still waiting keeps refusing a changed LOGIC, fresh entry or not.
    const after = openContainer(live, { profile: candidate.profile });
    const imageContinuation =
      boot.image === undefined ? null : decodeHostImage(base64ToBytes(boot.image)).continuation;
    for (const continuation of [imageContinuation, boot.replay?.continuation]) {
      for (const frame of continuation?.frames ?? []) {
        const logic = after.getResource("logic", frame.logic);
        if (!logic || fnv1a32(logic) !== frame.hash)
          throw new Error(`LOGIC ${frame.logic} changed while the game waited.`);
      }
    }
  }
  const restoreOnto = (engine: Engine) => {
    if (boot.image !== undefined)
      engine.restoreImage(base64ToBytes(boot.image), { preservePresentation: true });
    else engine.flags[9] = 1;
    if (boot.menus !== undefined) engine.restoreMenuState(boot.menus);
    if (boot.replay !== undefined)
      engine.restoreReplayState({
        ...boot.replay,
        patchGeneration: options.currentFiles
          ? ctx.run.engine!.patchGeneration
          : boot.replay.patchGeneration,
      });
  };
  restoreOnto(candidate);
  if (!options.currentFiles) {
    if (boot.fingerprint.v !== HISTORY_FINGERPRINT_VERSION)
      throw new Error(`History fingerprint ${boot.fingerprint.v} is unavailable.`);
    const recordedSemantic = historyBootSemantic(boot);
    const semantic = { ...recordedSemantic };
    if (semantic.image !== undefined) {
      const image = candidate.recordingImage();
      if (!image) throw new Error("The saved moment needs a completed progress entry.");
      semantic.image = bytesToBase64(image);
    }
    if (semantic.replay !== undefined) semantic.replay = candidate.captureReplayState();
    if (semantic.menus !== undefined) semantic.menus = candidate.readMenuState();
    if (
      !fingerprintMatchesRecorded(
        semantic,
        recordedSemantic,
        boot.fingerprint,
        candidate.profile,
        (num) => container.getResource("sound", num),
      )
    )
      throw new Error("The saved moment could not be reproduced.");
  }
  // Reconstruction and authentication above use the recording's rules and
  // fingerprint. Every adoption starts live execution under current rules
  // (docs/fidelity.md "Original restart state boundary"). Recapture the built
  // state before crossing that boundary, so released omissions are normalized
  // by the recorded engine, never by changing the retained boot's meaning.
  if (candidate.replayBehavior !== "1.2.6") {
    const image = boot.image === undefined ? null : candidate.recordingImage(true);
    if (boot.image !== undefined && image === null)
      throw new Error("The saved moment needs a completed progress entry.");
    const replay = candidate.captureReplayState(true);
    const menus = candidate.readMenuState();
    candidate = new Engine(container, facade.host, dictionary, {
      profile: candidate.profile,
      replayBehavior: "1.2.6",
      amigaRegion: candidate.amigaRegion,
      pcDisplay: candidate.pcDisplay,
      adoptDeclaredScriptSize: candidate.adoptsDeclaredScriptSize,
      legacyRoomMemory: candidate.legacyRoomMemory,
    });
    if (image) candidate.restoreImage(image, { preservePresentation: true });
    else candidate.flags[9] = 1;
    candidate.restoreMenuState(menus);
    candidate.restoreReplayState(replay);
  }
  const roomReentry =
    options.freshEntry === true ||
    (options.returnToPlay === true &&
      boot.image !== undefined &&
      roomResourcesChanged(candidate, recordedFiles, live));
  const cold = boot.image === undefined && !roomReentry;
  if (roomReentry) {
    if (!roomResourcesChanged(candidate, recordedFiles, live))
      throw new Error("The room's own parts did not change.");
    // Re-entry must validate the captured picture against the edited files.
    // Restoring directly on live hides that diff behind an unchanged plan.
    if (files !== recordedFiles) {
      candidate = new Engine(
        openContainer(recordedFiles, { profile: candidate.profile }),
        facade.host,
        dictionary,
        {
          profile: candidate.profile,
          amigaRegion: boot.amigaRegion ?? "ntsc",
          pcDisplay: candidate.pcDisplay,
          adoptDeclaredScriptSize: candidate.adoptsDeclaredScriptSize,
          replayBehavior: candidate.replayBehavior,
          legacyRoomMemory: candidate.legacyRoomMemory,
        },
      );
      restoreOnto(candidate);
    }
    // The detached candidate takes the current files and owes its room entry
    // before anything is replaced: a refusal leaves Create as it was, and the
    // admission, boot files and debugger below all bind to the final image.
    const entered = commitRoomReentry(
      ctx,
      candidate,
      candidate.prepareRoomReentry({ files: live }),
      "replacement",
    );
    if (entered.status !== "committed")
      throw new Error(entered.reason ?? "The room could not start fresh.");
  }
  const project = options.currentFiles ? ctx.boot.project : boot.project;
  const admission = ctx.projectLoader.prepareReplacement?.(candidate, project) ?? null;
  const run = ctx.run;
  const lane = admission?.lane ?? null;
  const carriedAdmission =
    options.currentFiles && run.projectAdmission && lane
      ? {
          ...lane,
          runToken: run.projectAdmission.runToken,
          epoch: run.projectAdmission.epoch,
          updateSerial: run.projectAdmission.updateSerial,
          highWater: run.projectAdmission.highWater,
          results: run.projectAdmission.results,
        }
      : lane;
  replaceRun(ctx, options.currentFiles ? "resume" : "history", {
    engine: candidate,
    admission:
      carriedAdmission ??
      (run.projectAdmission
        ? { ...run.projectAdmission, engine: candidate, epoch: run.projectAdmission.epoch + 1 }
        : null),
    project: admission?.project ?? project,
    dictionary,
    ...(options.returnToPlay ? { progress: { mode: "play" }, scratchSlots: {} } : {}),
    settings: {
      // The person's own choice, never a recording's: AI rooms can spend their budget.
      authorRooms: ctx.boot.authorRooms,
      createAllowed: ctx.boot.createAllowed,
      selectedSoundDevice: boot.soundDevice === 0 ? 0 : 1,
    },
    ...(options.debug
      ? { debug: true, debugSession: ctx.fns.prepareDebugReplacement(candidate) }
      : {}),
    rng: { word: boot.rng, policy: structuredClone(boot.rngPolicy ?? { kind: "external" }) },
    paused: options.paused,
    activate: facade.activate,
    resume: {
      boot,
      // A cold boot is the game's start, whichever session it replaces.
      cycle: options.cycle ?? (cold ? 0 : run.cycle.cycleCount),
      tick: options.tick ?? (cold ? 0 : run.cycle.tickCount),
      initialLogicStarted: !cold,
    },
  });
  ctx.history.resumedFrom = options.from ?? null;
  ctx.fns.setKeyWaiting(candidate.awaitingKey);
  // The owed entry is the room's next transition; the resumed segment boots
  // once that entry has drawn the room on the current files.
  if (roomReentry) {
    // The detached host could not drain the captured queues at new.room.
    ctx.host.roomInputBoundary?.();
    ctx.fns.markReenter();
  }
  ctx.fns.historyResume();
  ctx.fns.postFrame(true);
  return roomReentry;
}

/**
 * Play continues from the moment Create captured, on the current files. A
 * change to what that room has in use re-enters it, so Play shows the change;
 * the result names the room that started fresh.
 */
export function returnToPlay(ctx: WorkerContext, restart = false): { restartedRoom?: number } {
  const progress = ctx.run.progress;
  if (progress.mode === "play") return {};
  if (ctx.replay.replay || ctx.view.drive)
    throw new Error("Play needs the live game. Leave the replay or history view first.");
  if (restart) {
    const prepared = prepareRoomLaunch(ctx, { room: 0, beginning: true });
    replaceRun(ctx, "beginning", {
      engine: prepared.engine,
      admission: ctx.run.projectAdmission
        ? { ...ctx.run.projectAdmission, engine: prepared.engine }
        : null,
      project: ctx.boot.project,
      rng: prepared.rng,
      activate: prepared.activate,
      paused: ctx.livePause,
      progress: { mode: "play" },
      scratchSlots: {},
    });
    runRoomLaunch(ctx, prepared);
    ctx.fns.autosave(true);
    return {};
  }
  if (runsPlayGame(ctx, progress)) {
    ctx.run.progress = { mode: "play" };
    ctx.run.scratchSlots = {};
    ctx.fns.autosave(true);
    return {};
  }
  if (progress.stuck !== undefined && progress.returnPoint.image === undefined)
    throw new Error("Your game needs a fresh start. Choose Restart.");
  // The pause holds belong to the page, not to the captured moment, and the
  // page never hears of a restored pause.
  const options = {
    currentFiles: true,
    paused: ctx.livePause,
    cycle: progress.cycle,
    tick: progress.tick,
    returnToPlay: true,
  };
  let restarted: boolean;
  try {
    restarted = adoptResumePoint(ctx, progress.returnPoint, options);
  } catch (cause) {
    // The captured picture may not replay on the edited files. When the room's
    // own parts changed, it starts fresh from the captured moment instead.
    try {
      if (progress.returnPoint.image === undefined) throw cause;
      restarted = adoptResumePoint(ctx, progress.returnPoint, { ...options, freshEntry: true });
    } catch {
      throw new Error(
        `${cause instanceof Error ? cause.message : String(cause)} Choose Restart to play from the beginning.`,
        { cause },
      );
    }
  }
  const engine = ctx.run.engine!;
  ctx.previewVisitSerial++;
  ctx.fns.autosave(true);
  return restarted ? { restartedRoom: engine.vars[0]! } : {};
}
