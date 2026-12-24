/** Provider usage priced at a model's MODEL_CAPABILITIES rates, for the budgeted eval lanes. */
import type { LlmUsage } from "../../app/src/agent/llmClient.ts";
import { MODEL_CAPABILITIES, requestRates } from "../../src/agent/modelEffort.ts";

/** USD for one request's usage at the model's rates; null without a price. */
export function requestCost(model: string, usage: LlmUsage): number | null {
  const rate = MODEL_CAPABILITIES[model]?.price;
  if (!rate) return null;
  const { input, cacheRead, output } = requestRates(rate, usage.input);
  const reads = Math.min(usage.input, usage.cachedInput);
  const writes = Math.min(usage.input - reads, usage.cacheWriteInput);
  // A write kept for an hour costs twice the input rate, one kept for five minutes 1.25 times.
  const hour = Math.min(writes, usage.cacheWrite1h ?? 0);
  const fresh = usage.input - reads - writes + (writes - hour) * 1.25 + hour * 2;
  return (fresh * input + reads * cacheRead + usage.output * output) / 1e6;
}
