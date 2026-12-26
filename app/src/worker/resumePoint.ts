import { Engine } from "../../../src/runtime/engine.ts";
import { openContainer } from "../../../src/container/container.ts";
import { fingerprintMatchesRecorded } from "./releasedHostImage.ts";
import {
  HISTORY_FINGERPRINT_VERSION,
  historyBootSemantic,
  stampBoot,
  type HistoryBoot,
} from "../../../src/agent/history.ts";
import type { GameContainer } from "../../../src/types.ts";
import { base64ToBytes, bytesToBase64 } from "../project/bytes.ts";
import {
  filesIdentical,
  replacesPart,
  stageDictionary,
} from "../../../src/runtime/previewAdmission.ts";
import { compareRoomStart, roomStartsAgain } from "./roomArrival.ts";
import { detachedEngine, enterFrom, prepareRoomLaunch, runRoomLaunch } from "./roomLaunch.ts";
import { detachedHost, replaceRun, type PreparedRun } from "./runSession.ts";
import { newRunSession } from "./runState.ts";
import { configureSessionTiming } from "./session.ts";
import { createHistory } from "./history.ts";
import { UnbuiltRoomError } from "./gameStop.ts";
import type { CreateProgress, RunSession, WorkerContext } from "./context.ts";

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
  // A pass that never returns stays out of its moment, as an edit would leave it. The moment
  // stays such a one until Play has run a cycle from it.
  const stuck = gameStuck(ctx) || ctx.run.autosave.heldCycle === ctx.run.cycle.cycleCount;
  const returnPoint = ctx.fns.historySnapshot(unstarted, !unstarted, stuck);
  const { held } = ctx.run.progress;
  let progress: CreateProgress;
  if (returnPoint) {
    ctx.fns.autosave(true);
    progress = {
      mode: "create",
      returnPoint: stampBoot({
        ...returnPoint,
        clock: {
          ...(returnPoint.clock ?? ctx.run.clocks.cycle.snapshot()),
          paused: ctx.run.cycle.paused,
        },
      }),
      cycle: ctx.run.cycle.cycleCount,
      tick: ctx.run.cycle.tickCount,
      room: engine.vars[0]!,
    };
  } else if (
    held?.engine === engine &&
    held.message === engine.modalSerial &&
    held.progress.cycle === ctx.run.cycle.cycleCount
  ) {
    progress = held.progress;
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
  if (stuck) progress.stuck = true;
  ctx.run.progress = progress;
  ctx.run.scratchSlots = {};
  ctx.previewVisitSerial++;
}

/**
 * Rooms of the moment that Play returns to that have another number in these files. A version from
 * before the change has the first number again.
 */
export function movedRooms(
  progress: RunSession["progress"],
  files: GameContainer,
): Map<number, number> {
  const has = (room: number) => files.hasResource("logic", room);
  const rooms = progress.mode === "create" ? [...(progress.rooms ?? [])] : [];
  return new Map(rooms.filter(([from, to]) => from !== to && (has(to) || !has(from))));
}

/** That moment follows a room that gets another number; `files` still have the old one. */
export function followRooms(
  progress: RunSession["progress"],
  numbers: ReadonlyMap<number, number>,
  files: GameContainer,
): void {
  if (progress.mode !== "create" || !numbers.size) return;
  progress.rooms = movedRooms(progress, files);
  for (const [from, to] of numbers) {
    const first = [...progress.rooms].find(([, now]) => now === from)?.[0];
    if (first !== undefined || !progress.rooms.has(from)) progress.rooms.set(first ?? from, to);
  }
}

/** Name a loaded part that the committed files no longer have. */
function removedPart(moment: Engine, current: GameContainer): string | undefined {
  const { viewCache, sound } = moment.captureReplayState(true);
  for (const [kind, nums] of [
    ["view", viewCache.loaded],
    ["sound", sound ? [sound.num] : []],
  ] as const)
    for (const num of nums)
      if (!current.getResource(kind, num)) return `${kind.toUpperCase()} ${num} was removed.`;
  return undefined;
}

/**
 * Adopt the captured continuation on committed files, or an exact historical image. The moment
 * always opens on the files it was captured with; the committed files then go in where it stands.
 * A room that starts differently on them starts again; the result says so.
 */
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
    from?: { segment: string; seq: number; tick: number } | null;
  },
): boolean {
  if (!ctx.run.owner.active) throw new Error("Take back to play this game.");
  const current = options.currentFiles ? ctx.run.engine! : null;
  if (current && boot.profile !== undefined && boot.profile !== current.profile.id)
    throw new Error("The interpreter profile changed.");
  const profile = current?.profile ?? boot.profile;
  const cold = boot.image === undefined;
  // A game that has not begun starts on the committed files.
  const files =
    current && cold
      ? current.containerFiles
      : new Map(Object.entries(boot.files).map(([name, data]) => [name, base64ToBytes(data)]));
  const words = current?.containerFiles.get("WORDS.TOK");
  const dictionary = current
    ? words
      ? stageDictionary(words)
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
  if (boot.image !== undefined)
    candidate.restoreImage(base64ToBytes(boot.image), { preservePresentation: true });
  else candidate.flags[9] = 1;
  if (boot.menus !== undefined) candidate.restoreMenuState(boot.menus);
  if (boot.replay !== undefined)
    candidate.restoreReplayState({
      ...boot.replay,
      ...(current ? { patchGeneration: current.patchGeneration } : {}),
    });
  if (!current) {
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
  let restarted = false;
  if (current && !cold) {
    const { containerFiles } = current;
    const next = openContainer(containerFiles, { profile: current.profile });
    const rooms = movedRooms(ctx.run.progress, next);
    const moved = rooms.get(candidate.vars[0]!);
    const room = moved ?? candidate.vars[0]!;
    if (!next.getResource("logic", room)) throw new UnbuiltRoomError(room);
    const edited = !filesIdentical(candidate.containerFiles, containerFiles);
    const start =
      moved !== undefined
        ? "different"
        : compareRoomStart(candidate, containerFiles, boot.soundDevice, boot.rng, ctx.ports.now);
    restarted = start !== "broken" && roomStartsAgain(start, candidate, containerFiles);
    if (edited && !restarted) {
      const taken = candidate.commitPreviewUpdate(
        candidate.preparePreviewUpdate({ files: containerFiles }, { refit: true, rooms }),
        { messageWaiting: true, anyWindow: true },
      );
      if (taken.status !== "committed") {
        const removed = removedPart(candidate, next);
        // In Create the room starts and its mistake is named there, or another room is visited.
        if (options.returnToPlay ? start === "broken" : removed && !replacesPart(container, next))
          throw new Error(removed ?? "The room cannot start.");
        restarted = true;
      }
    }
    if (restarted) {
      const fresh = detachedEngine(candidate, containerFiles, candidate.profile, facade.host);
      enterFrom(candidate, fresh, rooms);
      candidate = fresh;
    }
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
  if (restarted) {
    // The detached host could not drain the captured queues at new.room.
    ctx.host.roomInputBoundary?.();
    ctx.fns.markReenter();
  }
  ctx.fns.historyResume();
  ctx.fns.postFrame(true);
  return restarted;
}

/**
 * Play continues from the moment Create captured, on the current files. A
 * change that shows only when the room starts restarts it; the result names it.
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
  if (progress.stuck && progress.returnPoint.image === undefined)
    throw new Error("Your game needs a fresh start. Choose Restart.");
  let restarted: boolean;
  try {
    restarted = adoptResumePoint(ctx, progress.returnPoint, {
      currentFiles: true,
      // The pause holds belong to the page, not to the captured moment, and the
      // page never hears of a restored pause.
      paused: ctx.livePause,
      cycle: progress.cycle,
      tick: progress.tick,
      returnToPlay: true,
    });
  } catch (cause) {
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)} Choose Restart to play from the beginning.`,
      { cause },
    );
  }
  const engine = ctx.run.engine!;
  ctx.previewVisitSerial++;
  if (progress.stuck) ctx.run.autosave.heldCycle = progress.cycle;
  if (!restarted && engine.modalKind !== null)
    ctx.run.progress = { mode: "play", held: { engine, message: engine.modalSerial, progress } };
  ctx.fns.autosave(true);
  if (!restarted) return {};
  const restartedRoom = engine.vars[0]!;
  // A paused game has no next cycle to draw the room.
  if (ctx.livePause) ctx.fns.poll(true);
  return { restartedRoom };
}

/**
 * Play's own checkpoint for a Project download. Create returns the captured
 * Play moment while the files and profile still match, never a temporary visit.
 */
export function recoverySnapshot(ctx: WorkerContext): {
  boot: HistoryBoot | null;
  cycle: number;
  room: number;
  temporary?: true;
} {
  const { progress, engine } = ctx.run;
  if (progress.mode !== "create") {
    return {
      boot: ctx.fns.historySnapshot(),
      cycle: ctx.run.cycle.cycleCount,
      room: engine?.vars[0] ?? 0,
    };
  }
  const { returnPoint, cycle, room, stuck } = progress;
  const matches =
    !stuck &&
    engine !== null &&
    returnPoint.image !== undefined &&
    returnPoint.profile === engine.profile.id &&
    returnPoint.dictionary.length === ctx.boot.liveDictionary.size &&
    returnPoint.dictionary.every(([word, id]) => ctx.boot.liveDictionary.get(word) === id) &&
    filesIdentical(
      new Map(Object.entries(returnPoint.files).map(([name, data]) => [name, base64ToBytes(data)])),
      engine.containerFiles,
    );
  return { boot: matches ? returnPoint : null, cycle, room, temporary: true };
}
