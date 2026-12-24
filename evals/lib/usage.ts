/** Provider usage priced at a model's MODEL_CAPABILITIES rates, for the budgeted eval lanes. */
import { readFileSync } from "node:fs";
import { AgentRun } from "../../app/src/agent/agentRun.ts";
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
 * The app's own count of a conversation: every reply, also those the client asks for by itself,
 * each at the price of the model that wrote it.
 */
export class PaidReplies extends AgentRun {
  /** Every model that wrote or declined a reply. */
  readonly models = new Set<string>();

  constructor(model: string) {
    super(model, () => {});
  }
  get spentUsd(): number {
    return this.snapshot().spent;
  }
  override recordStreamUsage(usage: LlmUsage, model?: string): void {
    if (model) this.models.add(model);
    super.recordStreamUsage(usage, model);
  }
}

/**
 * What an earlier new-game run cost, from its trace, for a second run on the same budget. Throws
 * unless that run finished a game that starts and says what it cost.
 */
export function spentBefore(tracePath: string): number {
  const run = JSON.parse(readFileSync(tracePath, "utf8")) as {
    genesisComplete: boolean;
    error?: string;
    spentUsd?: number;
    metrics: { boots: { success: boolean } };
  };
  const refuse = (why: string) =>
    new LiveRunRefused(`Refusing to start: the run before this one ${why} (${tracePath}).`);
  if (run.error) throw refuse(`stopped with "${run.error}"`);
  if (!run.genesisComplete || !run.metrics.boots.success) throw refuse("did not finish its game");
  if (typeof run.spentUsd !== "number") throw refuse("does not say what it cost");
  return run.spentUsd;
}
