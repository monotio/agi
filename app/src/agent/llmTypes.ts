import type { AgentToolImage, AgentToolResult } from "../../../src/agent/agentState.ts";
import type { ModelEffort } from "../../../src/agent/modelEffort.ts";

export type ProviderType = "anthropic" | "openai" | "gemini" | "stub";

export interface LlmConfig {
  provider: ProviderType;
  apiKey: string;
  model: string;
  effort?: ModelEffort;
  /** Isolated evaluation override; ordinary app requests use the shipped prompt. */
  systemPrompt?: string;
  budgetUsd?: number;
  /**
   * With the stub provider, a scripted model instead of the offline author
   * (referenceStub.ts): tests and the reference eval's dry run.
   */
  stubScript?: ReferenceStubScript;
}

/** The scripted reference scenarios: one views a region and uses it, one never looks. */
export type ReferenceStubScript = "reference-region" | "reference-never";

export interface ToolCallItem {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface LlmUsage {
  /** Total input tokens, including cache reads and writes. */
  input: number;
  output: number;
  cachedInput: number;
  cacheWriteInput: number;
  /** Input billed at the ordinary rate: total minus reads and writes. */
  ordinaryInput?: number;
  /** Cache writes by entry TTL, where the provider reports the split. */
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** Output spent on provider-internal reasoning, where reported. */
  reasoningOutput?: number;
  /** Provider accounting tier, where reported. */
  serviceTier?: string;
}

/** One provider request, measured — never assumed complete on a failed stream. */
export interface LlmRequestTelemetry {
  readonly sessionId?: string;
  provider: ProviderType;
  model: string;
  /** Provider-assigned response/request id, when delivered. */
  requestId?: string;
  /** 1-based provider request count within this conversation. */
  requestIndex: number;
  /** Non-cryptographic fingerprints of the static prefix for divergence diagnosis. */
  promptHash: string;
  catalogHash: string;
  /** ms from request start to the first stream event; absent when nothing streamed. */
  timeToFirstEventMs?: number;
  /** ms for the complete provider response. */
  responseMs: number;
  usage?: LlmUsage;
  /** Share of this request's input served from the provider's prompt cache. */
  cacheHitShare?: number;
  /** True when the stream ended early or errored — usage may be partial, not exact. */
  usageIncomplete: boolean;
  /** Tool-result text bytes and image stats the model was sent before this request. */
  toolResultTextBytes: number;
  imageCount: number;
  imagePixels: number;
}

export interface AssistantMessage {
  readonly id?: string;
  readonly phase?: "commentary" | "final_answer";
  readonly status?: string;
  readonly text: string;
}

export interface LlmTurnResult {
  assistantMessages?: readonly AssistantMessage[];
  stopReason?: string;
  outcome?: "completed";
  usage?: LlmUsage;
  telemetry?: LlmRequestTelemetry;

  text?: string;
  toolCalls: ToolCallItem[];
}

export interface UnifiedConversation {
  /**
   * Availability policy for this phase: which advertised tools may execute.
   * The advertised catalog itself stays stable for the life of the conversation
   * so the cached prefix survives phase changes. OpenAI restricts it
   * server-side via `allowed_tools`; elsewhere the host dispatcher remains the
   * deny-by-default authority. Omit names to make the full catalog available.
   */
  setAvailableTools(names?: readonly string[]): void;
  /**
   * Send one player turn. `images` travel as provider image blocks on the
   * same message — the upload path's reference art reaches the model the way
   * rendered tool previews do. A text-only request disables tools on the
   * provider and ends after the first response, even if it is only commentary.
   */
  sendUserMessage(
    text: string,
    images?: readonly AgentToolImage[],
    options?: { textOnly?: boolean },
  ): Promise<LlmTurnResult>;
  /**
   * Record tool results into the transcript without a provider request —
   * every call produced beside a terminal finish must land here too, even
   * when no next response will be requested.
   */
  appendToolResults(results: { toolCallId: string; result: AgentToolResult }[]): void;
  /** Request the next model response after appendToolResults. */
  complete(): Promise<LlmTurnResult>;
  getTranscript(): unknown[];
  recordInterruption?(text: string): void;
  getSessionId?(): string;
  getUsage?(): LlmUsage;
}
