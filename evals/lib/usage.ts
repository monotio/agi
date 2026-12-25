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
  /** The longest reply to ask for next, in tokens. */
  private readonly longest: () => number;
  private lostUsd = 0;
  private dearestUsd = 0;

  constructor(model: string, longest = () => Infinity) {
    super(model, () => {});
    this.longest = longest;
  }
  get spentUsd(): number {
    return this.snapshot().spent + this.lostUsd;
  }
  override async request<T>(
    send: (signal: AbortSignal, maxTokens: number) => Promise<T>,
  ): Promise<T> {
    const before = this.spentUsd;
    try {
      const reply = await super.request((signal, most) =>
        send(signal, Math.min(most, this.longest())),
      );
      this.dearestUsd = Math.max(this.dearestUsd, this.spentUsd - before);
      return reply;
    } catch (error) {
      // A provider's refusal has a status and is free. A reply that breaks off may be billed in
      // full without a word about it, so it counts as the dearest one so far.
      if ((error as { status?: number }).status === undefined)
        this.lostUsd += Math.max(0, this.dearestUsd - (this.spentUsd - before));
      throw error;
    }
  }
  override recordStreamUsage(usage: LlmUsage, model?: string): void {
    if (model) this.models.add(model);
    super.recordStreamUsage(usage, model);
  }
}

/**
 * What the earlier new-game runs on a budget cost together, from the trace of the last one. Throws
 * unless that run finished a game that starts and says what it cost.
 */
export function spentBefore(tracePath: string): number {
  const run = JSON.parse(readFileSync(tracePath, "utf8")) as {
    genesisComplete: boolean;
    error?: string;
    spentUsd?: number;
    spentBeforeUsd?: number;
    metrics: { boots: { success: boolean } };
  };
  const refuse = (why: string) =>
    new LiveRunRefused(`Refusing to start: the run before this one ${why} (${tracePath}).`);
  if (run.error) throw refuse(`stopped with "${run.error}"`);
  if (!run.genesisComplete || !run.metrics.boots.success) throw refuse("did not finish its game");
  if (typeof run.spentUsd !== "number") throw refuse("does not say what it cost");
  return run.spentUsd + (run.spentBeforeUsd ?? 0);
}
