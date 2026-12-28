import type { EngineApi } from "../engine/engineContext.ts";

/** Stop keeps what the task made so far. Before the task starts there is nothing to keep. */
export function stopRoomBuild(
  engine: Pick<EngineApi, "state" | "stopAgent" | "stopRoomGeneration">,
): void {
  if (engine.state.agentTask?.status === "running") engine.stopAgent();
  else engine.stopRoomGeneration();
}
