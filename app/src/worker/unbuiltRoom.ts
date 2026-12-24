import { openContainer } from "../../../src/container/container.ts";
import type { WorkerContext } from "./context.ts";
import type { WorkerControl } from "./workerProtocol.ts";

/**
 * The room the game moved to when it has no LOGIC. An exit may lead to a room
 * nobody has made yet, and the interpreter cannot go on from there.
 */
function missingRoom(ctx: WorkerContext): number | null {
  const engine = ctx.run.engine;
  const room = engine?.vars[0];
  if (!engine || !room) return null;
  try {
    const container = openContainer(engine.containerFiles, { profile: engine.profile });
    return container.getResource("logic", room) === null ? room : null;
  } catch {
    // A damaged record is there, so the interpreter's own message stands.
    return null;
  }
}

/**
 * The interpreter threw: what to tell the page. In an unbuilt room the run
 * also stands still until a Launch, a save point or another game replaces it.
 */
export function interpreterFailed(
  ctx: WorkerContext,
  error: unknown,
): Extract<WorkerControl, { type: "error" }> {
  const room = missingRoom(ctx);
  ctx.run.cycle.unbuiltRoom = room;
  return { type: "error", message: String(error), ...(room !== null ? { unbuiltRoom: room } : {}) };
}
