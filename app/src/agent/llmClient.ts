/**
 * BYOK LLM client supporting Anthropic (Claude Opus and Sonnet 5.6 and 5.5 / Fable 5.2 /
 * Haiku 5.5), OpenAI (GPT-6.2 Sol / Astra / Terra / Luna), and Google Gemini (Gemini 4 Neon /
 * Carbon / Hydrogen) directly from the browser with prompt caching.
 */
import type { AgentRun } from "./agentRun.ts";
import type { ToolDefinition } from "../../../src/agent/tools.ts";
import { createAnthropicConversation } from "./anthropicClient.ts";
import { createGeminiConversation } from "./geminiClient.ts";
import { createOpenAiConversation } from "./openaiClient.ts";
import type { LlmConfig, UnifiedConversation } from "./llmTypes.ts";

export type {
  LlmConfig,
  LlmRequestTelemetry,
  LlmTurnResult,
  LlmUsage,
  ProviderType,
  ReferenceStubScript,
  UnifiedConversation,
} from "./llmTypes.ts";
export { LlmRefusalError, LlmResponseError } from "./llmShared.ts";
export { createAnthropicConversation, createGeminiConversation, createOpenAiConversation };

export interface CreateLlmConversationOptions {
  readonly config: LlmConfig;
  readonly transcript?: unknown[] | undefined;
  readonly run?: AgentRun | undefined;
  readonly catalog?: readonly ToolDefinition[] | undefined;
  readonly sessionId?: string | undefined;
}

/** Create the configured provider conversation through one consistent options object. */
export function createLlmConversation({
  config,
  transcript,
  run,
  catalog,
  sessionId,
}: CreateLlmConversationOptions): UnifiedConversation {
  if (config.provider === "anthropic")
    return createAnthropicConversation(config, transcript, run, catalog, sessionId);
  if (config.provider === "openai")
    return createOpenAiConversation(config, transcript, sessionId, run, catalog);
  if (config.provider === "gemini")
    return createGeminiConversation(config, transcript, run, catalog, sessionId);
  throw new Error("The offline stub provider has no LLM conversation.");
}
