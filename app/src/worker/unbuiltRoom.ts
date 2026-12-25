import type { WorkerContext } from "./context.ts";
import type { WorkerControl } from "./workerProtocol.ts";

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

/**
 * The interpreter threw: what to tell the page. In an unbuilt room the run
 * also stands still until a Launch, a save point or another game replaces it.
 */
export function interpreterFailed(
  ctx: WorkerContext,
  error: unknown,
): Extract<WorkerControl, { type: "error" }> {
  const room = ctx.run.cycle.unbuiltRoom ?? missingRoom(ctx, error);
  ctx.run.cycle.unbuiltRoom = room;
  return { type: "error", message: String(error), ...(room !== null ? { unbuiltRoom: room } : {}) };
}
