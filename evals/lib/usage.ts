/** Provider usage priced at a model's MODEL_CAPABILITIES rates, for the budgeted eval lanes. */
import { readFileSync } from "node:fs";
import type { LlmUsage } from "../../app/src/agent/llmClient.ts";
import { MODEL_CAPABILITIES, requestRates } from "../../src/agent/modelEffort.ts";
import { LiveRunRefused } from "./live-guard.ts";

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

/**
 * What an earlier new-game run cost, from its trace, for a second run on the same budget. Throws
 * unless that run finished a game that starts and reported the usage of every reply.
 */
export function spentBefore(tracePath: string): number {
  const run = JSON.parse(readFileSync(tracePath, "utf8")) as {
    model: string;
    genesisComplete: boolean;
    error?: string;
    metrics: { boots: { success: boolean } };
    trace: { type: string; payload: { usage?: LlmUsage } }[];
  };
  const refuse = (why: string) =>
    new LiveRunRefused(`Refusing to start: the run before this one ${why} (${tracePath}).`);
  if (run.error) throw refuse(`stopped with "${run.error}"`);
  if (!run.genesisComplete || !run.metrics.boots.success) throw refuse("did not finish its game");
  let spent = 0;
  for (const { type, payload } of run.trace) {
    if (type !== "model_output") continue;
    const cost = payload.usage ? requestCost(run.model, payload.usage) : null;
    if (cost === null) throw refuse("has a reply without a known cost");
    spent += cost;
  }
  return spent;
}
