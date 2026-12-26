import { Engine, type EngineHost } from "../../../src/runtime/engine.ts";
import { openContainer } from "../../../src/container/container.ts";
import { roomEntryProblem, type RoomEntryState } from "../../../src/runtime/roomEntry.ts";
import {
  itemRoomAfter,
  renumberedRooms,
  stageDictionary,
} from "../../../src/runtime/previewAdmission.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import { detachedHost } from "./runSession.ts";
import type { HostRngState } from "../../../src/runtime/rng.ts";
import { interpreterFailed, UnbuiltRoomError } from "./gameStop.ts";
import { installProjectRestart } from "./projectRestart.ts";
import type { Inbound, WorkerContext } from "./context.ts";
import type { PreviewPreparedSession } from "./debuggerState.ts";
import type { EngineReplayState } from "../../../src/runtime/replayState.ts";

export interface RoomLaunchRequest {
  room: number;
  state?: RoomEntryState;
  beginning?: boolean;
  debug?: boolean;
  fromMyGame?: boolean;
}
export interface PreparedRoomLaunch {
  engine: Engine;
  activate(): void;
  rng: HostRngState;
  beginning: boolean;
  debug: boolean;
  debugSession?: PreviewPreparedSession;
}

/**
 * A room launch re-enters immediately, so its transferred cache exists only
 * until that entry clears it. Resources the update removed cannot be restored
 * and must not turn the whole launch into a recording validation failure;
 * ordinary saves keep their strict missing-resource checks.
 */
function dropMissingLaunchResources(
  replay: EngineReplayState,
  files: ReadonlyMap<string, Uint8Array>,
  profile: AgiProfile,
): void {
  const container = openContainer(files, { profile });
  const loaded = replay.viewCache.loaded.filter(
    (num) => container.getResource("view", num) !== null,
  );
  if (loaded.length !== replay.viewCache.loaded.length) {
    replay.viewCache.loaded = loaded;
    replay.viewCache.order = replay.viewCache.order.filter((num) => loaded.includes(num));
    if (replay.viewCache.loops)
      for (const key of Object.keys(replay.viewCache.loops))
        if (!loaded.includes(Number(key))) delete replay.viewCache.loops[key];
  }
}

/** A detached engine on these files, set up like the running one and not started yet. */
export function detachedEngine(
  prior: Engine,
  files: ReadonlyMap<string, Uint8Array>,
  profile: AgiProfile,
  host: EngineHost,
): Engine {
  const words = files.get("WORDS.TOK");
  const engine = new Engine(
    openContainer(files, { profile }),
    host,
    words ? stageDictionary(words) : new Map(),
    {
      profile,
      pcDisplay: prior.pcDisplay,
      adoptDeclaredScriptSize: prior.adoptsDeclaredScriptSize,
      replayBehavior: prior.replayBehavior,
      legacyRoomMemory: prior.legacyRoomMemory,
    },
  );
  engine.amigaRegion = prior.amigaRegion;
  return engine;
}

/**
 * Enter a room of a detached engine from the running game's state; its LOGIC runs next. `rooms`
 * names those that have another number there, with everything that lies in them.
 */
export function enterFrom(
  prior: Engine,
  engine: Engine,
  rooms: ReadonlyMap<number, number> = new Map(),
  room: number = rooms.get(prior.vars[0]!) ?? prior.vars[0]!,
  state: RoomEntryState = rooms.has(prior.vars[0]!) ? { cameFrom: { room } } : {},
): void {
  const { containerFiles: files, profile } = engine;
  const priorItems = prior.readState().inventory.length;
  const added = engine.readState().inventory.slice(priorItems);
  const before = openContainer(prior.containerFiles, { profile: prior.profile });
  const oldGlobal = before.getResource("logic", 0);
  const global = openContainer(files, { profile }).getResource("logic", 0);
  const sameGlobal =
    oldGlobal?.length === global?.length &&
    oldGlobal?.every((byte, index) => byte === global?.[index]);
  const { image, replay } = prior.captureRoomLaunchState(!sameGlobal);
  dropMissingLaunchResources(replay, files, profile);
  engine.restoreImage(image, { preservePresentation: true });
  engine.restoreReplayState(replay);
  engine.abortInteraction();
  for (const item of added) engine.setItemLocation(item.num, item.room);
  for (const { num, room } of engine.readState().inventory)
    engine.setItemLocation(num, itemRoomAfter(room, rooms));
  engine.reenterRoom(room, state);
}

/** Prepare a detached entry before changing any live state or host presentation. */
export function prepareRoomLaunch(
  ctx: WorkerContext,
  request: RoomLaunchRequest,
  files = ctx.run.engine!.containerFiles,
  profile: AgiProfile = ctx.run.engine!.profile,
  authority?: Pick<PreviewPreparedSession, "sources" | "sourceBindings" | "bindings">,
): PreparedRoomLaunch {
  if (!ctx.run.owner.active) throw new Error("Take back to play this game");
  const prior = ctx.run.engine!;
  if (!Number.isInteger(request.room) || request.room < 0 || request.room > 255)
    throw new Error("Choose a room between 0 and 255");
  for (const option of [request.beginning, request.debug])
    if (option !== undefined && typeof option !== "boolean")
      throw new Error("Launch options must be true or false");
  const before = openContainer(prior.containerFiles, { profile: prior.profile });
  const after = openContainer(files, { profile });
  const room = prior.vars[0]!;
  const rooms = renumberedRooms(before, after);
  if (
    before.getResource("logic", room) !== null &&
    after.getResource("logic", rooms.get(room) ?? room) === null
  )
    request = { ...request, room, beginning: true };
  if (!request.beginning && profile.id !== prior.profile.id)
    throw new Error("Choose From the beginning to change the interpreter profile");
  if (request.debug && !ctx.run.debugger.epoch)
    throw new Error("Open Debug before starting this launch");
  const state = request.state === undefined ? {} : request.state;
  const facade = detachedHost(ctx);
  const replacement = detachedEngine(prior, files, profile, facade.host);
  if (request.beginning) replacement.flags[9] = 1;
  const problem = roomEntryProblem(state, replacement.readState().inventory.length);
  if (problem) throw new Error(problem);
  if (!request.beginning && !after.getResource("logic", request.room))
    throw new UnbuiltRoomError(request.room, `Room ${request.room} needs a LOGIC to enter`);
  try {
    if (!request.beginning) enterFrom(prior, replacement, rooms, request.room, request.state);
  } catch (cause) {
    throw new Error(
      `Launch could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  return {
    engine: replacement,
    activate: facade.activate,
    beginning: request.beginning === true,
    // Explicit seeds override fresh-start entropy (docs/fidelity.md, "Host RNG policy").
    rng:
      state.seed !== undefined
        ? {
            word: state.seed,
            policy: {
              kind: "sequence",
              next: state.seed,
              cursor: 0,
              ...(ctx.run.progress.mode === "play" ? { untilRoomChange: true as const } : {}),
            },
          }
        : request.beginning
          ? { word: 0, policy: { kind: "external" } }
          : structuredClone(ctx.run.rng),
    debug: request.debug === true,
    ...(ctx.run.debugger.epoch
      ? { debugSession: ctx.fns.prepareDebugReplacement(replacement, authority) }
      : {}),
  };
}

/** Run a validated entry after its engine and source authority have moved together. */
export function runRoomLaunch(ctx: WorkerContext, prepared: PreparedRoomLaunch): void {
  const { engine: replacement } = prepared;
  if (!prepared.beginning) ctx.fns.markJump();
  ctx.fns.historyResume();
  try {
    ctx.fns.tickEngine();
  } catch (error) {
    // The room has started, and the page hears why it stopped at once.
    const report = interpreterFailed(ctx, error, true);
    if (ctx.run.cycle.stopped === null) throw error;
    ctx.ports.control(report);
    ctx.fns.postFrame(true);
    return;
  }
  if (!replacement.executionControlActive) ctx.fns.finishCycle();
  ctx.fns.noteTransition();
  ctx.fns.captureStateDiffs();
  ctx.fns.postFrame(true);
}

/** Null once the room runs, or why it does not. */
export function launchRoom(
  ctx: WorkerContext,
  msg: Inbound<"playHere">,
): { reason: string; unbuiltRoom?: number } | null {
  let prepared: PreparedRoomLaunch;
  try {
    prepared = prepareRoomLaunch(ctx, { room: msg.room, ...msg.launch });
  } catch (cause) {
    return {
      reason: `${cause instanceof Error ? cause.message : String(cause)}.`,
      ...(cause instanceof UnbuiltRoomError ? { unbuiltRoom: cause.room } : {}),
    };
  }
  ctx.fns.autosave(true);
  installProjectRestart(ctx, prepared.engine, prepared.beginning ? "beginning" : "launch", {
    rng: prepared.rng,
    paused: ctx.livePause,
    activate: prepared.activate,
    debug: prepared.debug,
    ...(prepared.debugSession ? { debugSession: prepared.debugSession } : {}),
  });
  runRoomLaunch(ctx, prepared);
  return null;
}
