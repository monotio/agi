import type { WorkerContext } from "./context.ts";
import type { GameStop, WorkerControl } from "./workerProtocol.ts";

/** Play's own game stands in a room without LOGIC, so Create cannot hand it back. */
export class UnbuiltRoomError extends Error {
  readonly room: number;
  constructor(room: number) {
    super(`Room ${room} needs a LOGIC.`);
    this.room = room;
  }
}

/**
 * The room the game moved to, when its missing LOGIC is what the interpreter threw about. An
 * exit may lead to a room nobody has made yet, and the interpreter cannot go on from there.
 */
function missingRoom(ctx: WorkerContext, error: unknown): number | null {
  const room = ctx.run.engine?.vars[0];
  return room && String(error) === `Error: logic resource ${room} not in container` ? room : null;
}

/** Why the run stands still, or null when this error ends it. */
function stopReason(
  ctx: WorkerContext,
  error: unknown,
  running: boolean,
): Omit<GameStop, "message"> | null {
  const unbuiltRoom = missingRoom(ctx, error);
  if (unbuiltRoom !== null) return { unbuiltRoom };
  if (ctx.run.progress.mode !== "create") return null;
  const at = ctx.run.engine?.logicFault;
  if (at && at.error === error) return { fault: { logic: at.logic, pc: at.pc } };
  return running ? { fault: {} } : null;
}

/**
 * The interpreter threw: what to tell the page. In an unbuilt room, and in Create at every error
 * of the game, the run also stands still until a Launch, a save point or another game replaces it.
 */
export function interpreterFailed(
  ctx: WorkerContext,
  error: unknown,
  running = false,
): Extract<WorkerControl, { type: "error" }> {
  const message = String(error);
  const reason = stopReason(ctx, error, running);
  if (reason) ctx.run.cycle.stopped ??= { message, ...reason };
  return { type: "error", ...(ctx.run.cycle.stopped ?? { message }) };
}
