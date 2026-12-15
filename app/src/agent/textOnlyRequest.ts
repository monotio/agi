import type { AgentRun } from "./agentRun.ts";

/** Use the task budget and AbortSignal without repeating an interrupted reply on Continue. */
export async function requestTextOnly<T>(
  run: AgentRun | undefined,
  send: (signal?: AbortSignal, maxTokens?: number) => Promise<T>,
): Promise<T> {
  if (!run) return send();
  const outcome = await run.request(async (signal, maxTokens) => {
    try {
      return { response: await send(signal, maxTokens) };
    } catch (error) {
      if (!signal.aborted) throw error;
      run.markUsageIncomplete();
      // Let the run reach its normal pause checkpoint without repeating send.
      return { error };
    }
  });
  if ("error" in outcome) throw outcome.error;
  return outcome.response;
}
