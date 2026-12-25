import {
  beginProviderBudget,
  subscribeProviderBudget,
  recordProviderSpend,
  providerBudgetReached,
  extendProviderBudget,
  type ProviderBudget,
} from "./providerBudget.ts";
import type { ReportedSpend } from "./reportedSpend.ts";
import { STOPPED, type PauseKind, type TaskPause } from "./taskPause.ts";
import type { LlmUsage } from "./llmClient.ts";

/** Thrown when a running agent task is cancelled so tool catch blocks rethrow it. */
export class AgentCancelledError extends Error {
  constructor(message = "Agent task cancelled. Unapplied changes were discarded.") {
    super(message);
    this.name = "AgentCancelledError";
  }
}
/** A stopped request that a new message replaces instead of being sent again. */
export class RequestReplacedError extends Error {}
import type { AgentToolResult } from "../../../src/agent/agentState.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import {
  MODEL_CAPABILITIES,
  modelCapability,
  modelPrice,
  providerUsageUrl,
  requestRates,
  type ModelProvider,
} from "../../../src/agent/modelEffort.ts";
export interface AgentRunState {
  /** Whose key the task runs on; AI settings can name another provider meanwhile. */
  provider?: ModelProvider | undefined;
  usageUrl?: string;
  progress: AgentProgress | null;
  status: "idle" | "running" | "paused";
  reason: string;
  /** What the task waits for while paused; picks the card's buttons. */
  pause?: PauseKind | undefined;
  spent: number;
  /** Provider-reported charges for this agent task, including autonomous image calls. */
  reportedSpent: number;
  budget: number;
  allowance: number;
  requests: number;
  usageIncomplete: boolean;
  priceKnown: boolean;
  /** Share of this task's input tokens served from the provider's prompt cache; null before any input. */
  cacheHitShare: number | null;
}

/** Ephemeral provider activity; never part of a saved conversation or game. */
export interface AgentProgress {
  phase: "waiting" | "thinking" | "text" | "tool";
  tool: string | null;
  text: string;
  startedAt: number;
  lastEventAt: number;
}

/** What a task has spent, in the shape it keeps while it waits. */
export interface TaskSpend {
  readonly amount: number;
  readonly budget: number;
  /** The task's own budget when it began, which Continue at the budget adds once more. */
  readonly allowance: number;
  readonly priceKnown: boolean;
  readonly incomplete: boolean;
}

/** A pause suspends the existing async task, including its staged resource container. */
/** A task's budget until the player chooses another; evals start from it too. */
export { DEFAULT_TASK_BUDGET_USD } from "../settings/aiSettings.ts";
import { DEFAULT_TASK_BUDGET_USD } from "../settings/aiSettings.ts";

type RunLifecycle =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly runId: number }
  | {
      readonly kind: "stopping";
      readonly runId: number;
      reason: string;
      pause: PauseKind;
    }
  | {
      readonly kind: "paused";
      readonly runId: number;
      reason: string;
      pause: PauseKind;
      readonly promise: Promise<void>;
      readonly resolve: () => void;
    }
  | { readonly kind: "cancelled"; readonly runId: number };

function lifecycleStatus(lifecycle: RunLifecycle): AgentRunState["status"] {
  switch (lifecycle.kind) {
    case "paused":
      return "paused";
    case "running":
    case "stopping":
      return "running";
    case "idle":
    case "cancelled":
      return "idle";
  }
}

function lifecycleReason(lifecycle: RunLifecycle): string {
  return lifecycle.kind === "stopping" || lifecycle.kind === "paused" ? lifecycle.reason : "";
}

export class AgentRun {
  private state: Omit<AgentRunState, "status" | "reason">;
  private lifecycle: RunLifecycle = { kind: "idle" };
  private nextRunId = 0;
  /** Live in-flight request abort controllers for the current run, independent of lifecycle variant. */
  private readonly activeControllers = new Set<AbortController>();
  private account: ProviderBudget | null = null;
  private model: string;
  private readonly changed: (state: AgentRunState) => void;
  private readonly allowance: number;
  private signatures: string[] = [];
  private streamUsage: Record<string, { charge: number; input: number; cachedInput: number }> = {};
  /** This task's input tokens and the cached share of them, for the hit share. */
  private taskInput = 0;
  private taskCachedInput = 0;
  private progressTimer: ReturnType<typeof setTimeout> | undefined;

  /** Whether the last task was cancelled, whatever error its aborted request ended with. */
  cancelled = false;
  /** Set when the run ended so that its task can wait outside memory: why it waits. */
  aside: TaskPause | null = null;
  /** Whether a message arrived that a stopped request should make way for. */
  hasNewMessage = (): boolean => false;
  constructor(
    model: string,
    changed: (state: AgentRunState) => void,
    budget = DEFAULT_TASK_BUDGET_USD,
  ) {
    if (!Number.isFinite(budget) || budget <= 0) throw new Error("Task budget must be positive.");
    this.model = model;
    this.changed = changed;
    this.allowance = budget;
    this.state = {
      usageUrl: providerUsageUrl(MODEL_CAPABILITIES[model]?.provider),
      progress: null,
      spent: 0,
      reportedSpent: 0,
      budget,
      allowance: budget,
      requests: 0,
      usageIncomplete: false,
      priceKnown: !!modelPrice(model),
      cacheHitShare: null,
    };
  }
  snapshot(): AgentRunState {
    return {
      ...this.state,
      provider: MODEL_CAPABILITIES[this.model]?.provider,
      status: lifecycleStatus(this.lifecycle),
      reason: lifecycleReason(this.lifecycle),
      pause: "pause" in this.lifecycle ? this.lifecycle.pause : undefined,
      ...(this.account
        ? {
            spent: this.account.spent,
            budget: this.account.limit,
            usageIncomplete: this.state.usageIncomplete || this.account.usageIncomplete,
          }
        : {}),
      progress: this.state.progress ? { ...this.state.progress } : null,
    };
  }
  private publish(): void {
    this.changed(this.snapshot());
  }
  private clearProgressTimer(): void {
    if (this.progressTimer !== undefined) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
  }
  private abortActiveControllers(): void {
    for (const controller of this.activeControllers) controller.abort();
  }
  private ownsRun(runId: number | null): boolean {
    const current = this.lifecycle as RunLifecycle;
    if (runId === null) return current.kind === "idle";
    return current.kind !== "idle" && current.runId === runId;
  }
  updateProgress(phase?: AgentProgress["phase"], text = "", tool?: string): void {
    if (this.lifecycle.kind !== "running") return;
    const progress = this.state.progress;
    if (!progress) return;
    const previous = progress.phase;
    if (phase) progress.phase = phase;
    if (tool !== undefined) progress.tool = tool;
    progress.text = (progress.text + text).slice(0, 16000);
    progress.lastEventAt = Date.now();
    // Phase changes appear immediately; token bursts cause at most ten UI updates a second.
    if (previous !== progress.phase) this.publish();
    if (this.progressTimer === undefined)
      this.progressTimer = setTimeout(() => {
        this.progressTimer = undefined;
        if (this.lifecycle.kind === "running" && this.state.progress !== null) this.publish();
      }, 100);
  }
  markUsageIncomplete(): void {
    this.state.usageIncomplete = true;
    this.publish();
  }
  /** `earlier` is what the same task spent before it was taken up again; it still counts. */
  async run<T>(work: () => Promise<T>, earlier?: TaskSpend): Promise<T> {
    if (this.lifecycle.kind !== "idle") throw new Error("An agent task is already active.");
    const runId = ++this.nextRunId;
    this.cancelled = false;
    this.aside = null;
    this.state = {
      ...this.state,
      progress: null,
      spent: earlier?.amount ?? 0,
      reportedSpent: earlier?.amount ?? 0,
      budget: earlier?.budget ?? this.allowance,
      requests: 0,
      usageIncomplete: earlier?.incomplete ?? false,
      priceKnown: !!modelPrice(this.model) && earlier?.priceKnown !== false,
      cacheHitShare: null,
    };
    this.account = beginProviderBudget(this.allowance);
    const unsubscribeBudget = subscribeProviderBudget(this.account, () => this.publish());
    this.taskInput = 0;
    this.taskCachedInput = 0;
    this.signatures = [];
    this.streamUsage = {};
    this.activeControllers.clear();
    this.lifecycle = { kind: "running", runId };
    this.publish();
    try {
      return await work();
    } finally {
      unsubscribeBudget();
      this.clearProgressTimer();
      this.state.progress = null;
      // Re-read the full union: work() may have transitioned lifecycle asynchronously.
      const ending = this.lifecycle as RunLifecycle;
      this.lifecycle = { kind: "idle" };
      this.abortActiveControllers();
      this.activeControllers.clear();
      if (ending.kind === "paused") ending.resolve();
      this.publish();
    }
  }
  pause(reason: string, pause: PauseKind = "stopped"): void {
    if (this.lifecycle.kind === "running") {
      this.lifecycle = {
        kind: "stopping",
        runId: this.lifecycle.runId,
        reason,
        pause,
      };
    } else if (this.lifecycle.kind === "stopping" || this.lifecycle.kind === "paused") {
      this.lifecycle.reason = reason;
      this.lifecycle.pause = pause;
    }
  }
  stop(): void {
    const reason = STOPPED;
    if (this.lifecycle.kind === "running") {
      this.clearProgressTimer();
      this.lifecycle = {
        kind: "stopping",
        runId: this.lifecycle.runId,
        reason,
        pause: "stopped",
      };
      this.abortActiveControllers();
      this.publish();
      return;
    }
    if (this.lifecycle.kind === "stopping") {
      this.clearProgressTimer();
      this.lifecycle.reason = reason;
      this.lifecycle.pause = "stopped";
      this.abortActiveControllers();
      this.publish();
      return;
    }
    if (this.lifecycle.kind === "paused") {
      this.clearProgressTimer();
      this.lifecycle.reason = reason;
      this.lifecycle.pause = "stopped";
      this.abortActiveControllers();
      this.publish();
    }
  }
  assertActive(): void {
    if (this.lifecycle.kind === "cancelled") throw new AgentCancelledError();
  }
  cancel(): void {
    if (this.lifecycle.kind === "idle" || this.lifecycle.kind === "cancelled") return;
    const prev = this.lifecycle;
    this.clearProgressTimer();
    this.lifecycle = { kind: "cancelled", runId: prev.runId };
    this.cancelled = true;
    this.abortActiveControllers();
    if (prev.kind === "paused") prev.resolve();
  }
  /** A paused task goes on with another model, so its next replies cost what that one costs. */
  useModel(model: string): void {
    const capability = MODEL_CAPABILITIES[model];
    // What one model declined, another may do.
    const declined = this.lifecycle.kind === "paused" && this.lifecycle.pause === "refused";
    if (declined && model !== this.model) this.pause(STOPPED);
    this.model = model;
    this.state.usageUrl = providerUsageUrl(capability?.provider);
    this.state.priceKnown &&= !!modelPrice(model);
    this.publish();
  }
  /** End the run without discarding its task: the caller keeps the work and why it waits. */
  setAside(): void {
    if (this.lifecycle.kind === "idle" || this.lifecycle.kind === "cancelled") return;
    this.aside =
      this.lifecycle.kind === "running"
        ? { kind: "stopped", reason: STOPPED }
        : { kind: this.lifecycle.pause, reason: this.lifecycle.reason };
    this.cancel();
  }
  resume(_requestLimit?: number): void {
    if (this.lifecycle.kind !== "paused" && this.lifecycle.kind !== "stopping") return;
    if (this.account && providerBudgetReached(this.account)) {
      extendProviderBudget(this.account);
      this.state.budget = this.account.limit;
    }
    this.signatures = [];
    if (this.lifecycle.kind === "paused") {
      const { resolve, runId } = this.lifecycle;
      this.lifecycle = { kind: "running", runId };
      resolve();
      this.publish();
      return;
    }
    this.lifecycle = { kind: "running", runId: this.lifecycle.runId };
    this.publish();
  }
  recordUsage(usage: LlmUsage, model = this.model): void {
    this.applyUsage(usage, model, false);
  }
  /** Providers report cumulative usage for the current stream; count each token once. */
  recordStreamUsage(usage: LlmUsage, model = this.model): void {
    this.applyUsage(usage, model, true);
  }
  private applyUsage(usage: LlmUsage, model: string, cumulative: boolean): void {
    const previous = cumulative ? this.streamUsage[model] : undefined;
    this.taskInput += usage.input - (previous?.input ?? 0);
    this.taskCachedInput += Math.min(usage.input, usage.cachedInput) - (previous?.cachedInput ?? 0);
    this.state.cacheHitShare = this.taskInput > 0 ? this.taskCachedInput / this.taskInput : null;
    const price = modelPrice(model);
    if (!price) {
      this.state.priceKnown = false;
      this.state.usageIncomplete = true;
    }
    // A model nobody has priced yet may answer after a refusal. The chosen model's price stands in
    // for it, so the task still reaches its budget and pauses.
    const rate = price ?? modelPrice(this.model);
    if (!rate) {
      this.publish();
      return;
    }
    const { input, cacheRead, output: outputRate } = requestRates(rate, usage.input);
    const reads = Math.min(usage.input, usage.cachedInput);
    const writes = Math.min(usage.input - reads, usage.cacheWriteInput);
    // A cache write costs 1.25x the input rate for a 5-minute entry and 2x
    // for a 1-hour one (the static prefix, llmClient.ts); where the provider
    // reports the split, price each part, else assume the 5-minute rate.
    const writes1h = Math.min(writes, usage.cacheWrite1h ?? 0);
    const writes5m = writes - writes1h;
    const inputCost =
      ((usage.input - reads - writes) * input +
        reads * cacheRead +
        writes5m * input * 1.25 +
        writes1h * input * 2) /
      1e6;
    const cost = inputCost + (usage.output * outputRate) / 1e6;
    const charge = cost - (previous?.charge ?? 0);
    if (cumulative)
      this.streamUsage[model] = {
        charge: cost,
        input: usage.input,
        cachedInput: Math.min(usage.input, usage.cachedInput),
      };
    this.state.reportedSpent += charge;
    this.state.spent += charge;
    if (this.account) recordProviderSpend(this.account, charge);
    this.publish();
  }
  /** Record spend reported by an autonomous tool request (e.g. image generation). */
  recordImageSpend(spend: ReportedSpend): void {
    if (!spend.priceKnown) this.state.priceKnown = false;
    if (spend.incomplete) this.state.usageIncomplete = true;
    this.state.reportedSpent += spend.amount;
    this.state.spent += spend.amount;
    if (this.account) recordProviderSpend(this.account, spend.amount, spend.incomplete);
    else this.publish();
  }
  /**
   * Run a single paid tool request (e.g. image generation) under the task's
   * budget checkpoint and AbortSignal without automatically retrying on Stop,
   * so a stopped image request is never silently re-billed on Continue.
   */
  async runToolRequest<T>(toolName: string, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const admittedRunId = this.lifecycle.kind === "idle" ? null : this.lifecycle.runId;
    await this.checkpointForRun(admittedRunId, true);
    const beforeSend = this.lifecycle as RunLifecycle;
    if (admittedRunId !== null) {
      if (
        beforeSend.kind === "idle" ||
        beforeSend.runId !== admittedRunId ||
        beforeSend.kind === "cancelled"
      )
        throw new AgentCancelledError();
      if (beforeSend.kind === "stopping" || beforeSend.kind === "paused")
        throw new Error("Stopped before image generation started.");
    } else if (beforeSend.kind !== "idle") {
      throw new AgentCancelledError();
    }
    const controller = new AbortController();
    this.activeControllers.add(controller);
    this.state.progress = {
      phase: "tool",
      tool: toolName,
      text: "",
      startedAt: Date.now(),
      lastEventAt: Date.now(),
    };
    this.publish();
    try {
      return await send(controller.signal);
    } catch (error) {
      if (!this.ownsRun(admittedRunId)) throw new AgentCancelledError();
      if (controller.signal.aborted) this.state.usageIncomplete = true;
      const afterError = this.lifecycle as RunLifecycle;
      if (afterError.kind === "cancelled" || (admittedRunId !== null && afterError.kind === "idle"))
        throw new AgentCancelledError();
      throw error;
    } finally {
      this.activeControllers.delete(controller);
      if (this.ownsRun(admittedRunId)) {
        this.clearProgressTimer();
        this.state.progress = null;
        this.publish();
      }
    }
  }
  recordTool(
    name: string,
    args: Record<string, unknown>,
    result: AgentToolResult,
    revision?: string | number,
  ): void {
    // Compare recent observations, not call IDs. Different results remain productive.
    const signature = JSON.stringify([
      name,
      args,
      revision,
      result.images?.map(({ png, caption, mime }) => [sha256Hex(png), caption, mime]),
      result.audio?.map(({ wav, caption, mimeType }) => [sha256Hex(wav), caption, mimeType]),
      { ...result, images: undefined, audio: undefined },
    ]);
    this.signatures.push(signature);
    if (this.signatures.length > 16) this.signatures.shift();
    if (this.signatures.filter((value) => value === signature).length >= 8) {
      this.pause("The agent is repeating the same operation without new results.", "repeating");
    }
  }
  async checkpoint(billable = true): Promise<void> {
    const admittedRunId = this.lifecycle.kind === "idle" ? null : this.lifecycle.runId;
    await this.checkpointForRun(admittedRunId, billable);
  }
  /** Resolves once the run may go on, with whether it had to wait. */
  private async checkpointForRun(
    admittedRunId: number | null,
    billable: boolean,
  ): Promise<boolean> {
    for (let waited = false; ; waited = true) {
      const current = this.lifecycle as RunLifecycle;
      if (current.kind === "cancelled") throw new AgentCancelledError();
      if (current.kind === "idle") return waited;
      if (admittedRunId !== null && current.runId !== admittedRunId) return waited;
      // However it began, a pause at a reached budget says so: only its Continue spends more.
      const pausing = billable || current.kind === "stopping";
      if (pausing && this.account && providerBudgetReached(this.account)) {
        const budgetReason =
          "Budget reached. Continue adds another task budget. Your work is kept.";
        if (current.kind === "running") {
          this.pause(budgetReason, "budget");
          continue;
        }
        if (current.kind === "stopping" && current.reason !== budgetReason) {
          current.reason = budgetReason;
          current.pause = "budget";
        } else if (current.kind === "paused" && current.reason !== budgetReason) {
          current.reason = budgetReason;
          current.pause = "budget";
          this.publish();
          continue;
        }
      }
      if (current.kind === "running") return waited;
      if (current.kind === "stopping") {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        this.lifecycle = {
          kind: "paused",
          runId: current.runId,
          reason: current.reason,
          pause: current.pause,
          promise,
          resolve,
        };
        this.publish();
        await promise;
      } else {
        await current.promise;
      }
    }
  }
  async request<T>(send: (signal: AbortSignal, maxTokens: number) => Promise<T>): Promise<T> {
    const admittedRunId = this.lifecycle.kind === "idle" ? null : this.lifecycle.runId;
    let waited = false;
    for (;;) {
      waited = (await this.checkpointForRun(admittedRunId, true)) || waited;
      // A message sent while this request waited goes first, so the next reply knows it.
      if (waited && this.hasNewMessage()) throw new RequestReplacedError();
      // Synchronous admission gate after checkpoint(): cancellation, run exit,
      // or a newer stop that arrived in the microtask window must never admit send().
      const beforeSend = this.lifecycle as RunLifecycle;
      if (admittedRunId !== null) {
        if (
          beforeSend.kind === "idle" ||
          beforeSend.runId !== admittedRunId ||
          beforeSend.kind === "cancelled"
        )
          throw new AgentCancelledError();
        if (beforeSend.kind === "stopping" || beforeSend.kind === "paused") continue;
      } else if (beforeSend.kind !== "idle") {
        throw new AgentCancelledError();
      }
      // No wall-clock cut: a long turn at high effort is normal, and the SDKs
      // swallow keep-alive pings, so silence cannot be told from a stall.
      // The budget and Stop (which aborts here) are the controls.
      const controller = new AbortController();
      this.activeControllers.add(controller);
      const maxTokens = modelCapability(this.model).maxOutputTokens;
      this.streamUsage = {};
      this.state.requests++;
      this.state.progress = {
        phase: "waiting",
        tool: null,
        text: "",
        startedAt: Date.now(),
        lastEventAt: Date.now(),
      };
      this.publish();
      const afterPublish = this.lifecycle as RunLifecycle;
      if (admittedRunId !== null) {
        if (
          afterPublish.kind === "idle" ||
          afterPublish.runId !== admittedRunId ||
          afterPublish.kind === "cancelled"
        ) {
          this.activeControllers.delete(controller);
          if (this.ownsRun(admittedRunId)) {
            this.clearProgressTimer();
            this.state.progress = null;
            this.publish();
          }
          throw new AgentCancelledError();
        }
        if (afterPublish.kind === "stopping" || afterPublish.kind === "paused") {
          this.activeControllers.delete(controller);
          this.clearProgressTimer();
          this.state.progress = null;
          this.state.requests--;
          this.publish();
          continue;
        }
      }
      let response: T;
      try {
        response = await send(controller.signal, maxTokens);
      } catch (error) {
        if (!this.ownsRun(admittedRunId)) throw error;
        this.state.usageIncomplete = true;
        const afterError = this.lifecycle as RunLifecycle;
        if (
          !controller.signal.aborted ||
          afterError.kind === "cancelled" ||
          afterError.kind === "idle"
        )
          throw error;
        // An aborted provider request may still be billed; do not call this total exact.
        waited = true;
        continue;
      } finally {
        this.activeControllers.delete(controller);
        if (this.ownsRun(admittedRunId)) {
          this.clearProgressTimer();
          this.state.progress = null;
          this.publish();
        }
      }
      if (!this.ownsRun(admittedRunId)) return response;
      // The reply is paid for, so its work counts before a reached budget pauses the next request.
      await this.checkpointForRun(admittedRunId, false);
      return response;
    }
  }
}
