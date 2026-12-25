import type Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaUsage,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { validateTranscript } from "../../../src/agent/transcript.ts";
import type { AgentRun } from "./agentRun.ts";
import { requestTextOnly } from "./textOnlyRequest.ts";
import type { AgentToolImage } from "../../../src/agent/agentState.ts";
import { AGENT_TOOLS, type ToolDefinition } from "../../../src/agent/tools.ts";
import {
  splitToolResult,
  anthropicToolContent,
  anthropicToolDefinitions,
  anthropicToolResult,
} from "../../../src/agent/toolTransport.ts";
import { AGI_SYSTEM_PROMPT } from "../../../src/agent/prompt.ts";
import {
  MODEL_CAPABILITIES,
  modelCapability,
  resolveModelEffort,
  type ModelEffort,
  DEFAULT_MODELS,
} from "../../../src/agent/modelEffort.ts";
import { brokenStreamError, cleanProviderText, requireKey } from "./providerFailure.ts";
import type {
  LlmConfig,
  LlmRequestTelemetry,
  LlmTurnResult,
  LlmUsage,
  ToolCallItem,
  UnifiedConversation,
} from "./llmTypes.ts";
import {
  LlmRefusalError,
  LlmLengthError,
  LlmResponseError,
  anthropicUsage,
  cacheHitShare,
  fnv1a,
  getDevBaseUrl,
  pngPixels,
  recordAnthropicStreamUsage,
  recordUsage,
  userActionText,
  withProviderErrors,
} from "./llmShared.ts";

/**
 * The part of a reply that goes back on the next turn. When a model declines partway through a
 * stream, another one continues after a `fallback` block, from the first one's text only: the
 * first one's tool calls and reasoning must be left out. The answer's reasoning goes too, since
 * the API accepts it only beside a `fallback` block, which saved chats do not hold.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/responses
 */
function keptReply(content: readonly BetaContentBlock[]): BetaContentBlock[] {
  const handover = content.findLastIndex((block) => block.type === "fallback");
  if (handover < 0) return [...content];
  return content.filter(
    (block, index) =>
      block.type === "text" ||
      (index > handover && block.type !== "thinking" && block.type !== "redacted_thinking"),
  );
}

/**
 * Creates an Anthropic multi-turn conversation with strict prompt caching.
 * Anthropic's cache order is tools -> system -> messages, so two of the four
 * breakpoints do the whole job: one explicit marker on the system block ends
 * the static prefix (the catalog and the prompt, identical for every
 * session) and the top-level cache_control rolls an automatic breakpoint over
 * the growing tail. The static marker keeps a 1-hour entry because a player
 * often plays for more than five minutes between turns: it costs 2x instead
 * of 1.25x to write once an hour and saves a full re-write of the catalog and
 * prompt on every turn that follows a pause. The tail stays on the default
 * 5-minute entry, refreshed by every request of a turn (a longer entry must
 * precede a shorter one, and this order satisfies that). No marker sits
 * between them: a breakpoint mid-history would only duplicate the automatic
 * one within its 20-block lookback.
 *
 * Transcript history is strictly append-only and carries no cache
 * annotations — markers are transport metadata applied to the outbound
 * request only. Nothing rewrites a message that has a reply after it: a rewrite
 * invalidates every cached block after it, and on models with preserved thinking
 * it is a history edit the API may reject. Only a refusal takes back the end.
 * evals/cache-probe.ts measures the prefix each request shares with its predecessor.
 */
export function createAnthropicConversation(
  config: LlmConfig,
  initialTranscript?: unknown[],
  run?: AgentRun,
  /**
   * A narrower catalog for a scoped session (e.g. the LOGIC editor project
   * agent). Copied at creation and stable for the conversation's life; the
   * default stays the full AGENT_TOOLS for every existing caller.
   */
  catalog?: readonly ToolDefinition[],
  initialSessionId?: string,
): UnifiedConversation {
  let client: Promise<Anthropic> | undefined;
  let requestSignal: AbortSignal | undefined;
  let usageIncomplete = false;
  /** The service may charge for a request whose answer never came, and the SDK sends it again. */
  const noAnswer = (error: unknown): never => {
    usageIncomplete = true;
    run?.markUsageIncomplete();
    throw error;
  };
  const getClient = () =>
    (client ??= import("@anthropic-ai/sdk").then(
      ({ default: Anthropic }) =>
        new Anthropic({
          apiKey: config.apiKey,
          baseURL: getDevBaseUrl("/api/anthropic"),
          dangerouslyAllowBrowser: true,
          // The SDK's own retries (twice, with backoff and retry-after) absorb a
          // transient 429, 5xx or overload before the turn and its staged work fail.
          maxRetries: 2,
          timeout: 600000,
          // Keep Stop attached to the response body for the whole stream.
          fetch: async (url, init) => {
            const signal =
              requestSignal && init?.signal
                ? AbortSignal.any([requestSignal, init.signal])
                : (requestSignal ?? init?.signal);
            const response = await fetch(url, { ...init, signal: signal ?? null }).catch(noAnswer);
            if (!response.body || !signal) return response;
            return new Response(response.body.pipeThrough(new TransformStream(), { signal }), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          },
        }),
    ));

  // A custom catalog is detached completely — names, descriptions and nested
  // schemas — so caller mutation afterwards cannot rewrite the cached prefix.
  const tools = anthropicToolDefinitions(
    catalog ? catalog.map((tool) => structuredClone(tool)) : AGENT_TOOLS,
  ) as unknown as Anthropic.Tool[];
  const totalUsage: LlmUsage = { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 };
  const catalogHash = fnv1a(JSON.stringify(tools));
  const promptHash = fnv1a(config.systemPrompt ?? AGI_SYSTEM_PROMPT);
  let requestCount = 0;
  let pendingToolContent = { textBytes: 0, imageCount: 0, imagePixels: 0 };

  const messages: BetaMessageParam[] = Array.isArray(initialTranscript)
    ? JSON.parse(JSON.stringify(validateTranscript(initialTranscript, config.provider, true)))
    : [];

  const sessionId = initialSessionId || crypto.randomUUID();
  let contextStart = Math.max(
    0,
    messages.findLastIndex(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((block) => block.type === "compaction" && block.content != null),
    ),
  );

  function closePending(reason: string): void {
    const pending = new Set<string>();
    for (const message of messages)
      if (Array.isArray(message.content))
        for (const block of message.content) {
          if (block.type === "tool_use") pending.add(block.id);
          else if (block.type === "tool_result") pending.delete(block.tool_use_id);
        }
    if (pending.size)
      messages.push({
        role: "user",
        content: [...pending].map((id) => ({
          type: "tool_result" as const,
          tool_use_id: id,
          is_error: true,
          content: `Tool call was not executed: ${reason}`,
        })),
      });
  }

  /**
   * A model declines every later request that still holds the turn it declined, so what that
   * request added is taken back and the reply is never kept. A tool call must keep a result, so
   * a result loses its content only. Everything up to the last reply stays as it was, which
   * keeps the reasoning in it valid.
   * https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
   */
  function takeBackTurn(): void {
    const lastReply = messages.findLastIndex((message) => message.role === "assistant");
    const results = messages
      .slice(lastReply + 1)
      .flatMap(({ content }) => (Array.isArray(content) ? content : []))
      .filter((block) => block.type === "tool_result");
    for (const result of results)
      result.content =
        "The result of this call was left out. Read the game to see what it holds now.";
    const last = messages.at(-1)?.content;
    if (!Array.isArray(last) || !last.some((block) => block.type === "tool_result")) messages.pop();
  }

  async function step(textOnly = false): Promise<LlmTurnResult> {
    validateTranscript(messages, "anthropic");
    const requestIndex = ++requestCount;
    const toolContent = pendingToolContent;
    pendingToolContent = { textBytes: 0, imageCount: 0, imagePixels: 0 };
    let firstEventMs: number | undefined;
    let responseMs = 0;
    usageIncomplete = false;
    const send = async (
      signal?: AbortSignal,
      maxTokens = modelCapability(config.model, config.provider).maxOutputTokens,
    ) => {
      const startedAt = performance.now();
      requestSignal = signal;
      const anthropicCapability = modelCapability(
        config.model || DEFAULT_MODELS.anthropic,
        "anthropic",
      );
      // Official SDK accumulation preserves thinking signatures and complete tool inputs.
      // https://platform.claude.com/docs/en/build-with-claude/streaming
      const client = await getClient();
      const key = (client.apiKey = requireKey("anthropic", config.apiKey));
      const stream = client.beta.messages.stream(
        {
          model: config.model || DEFAULT_MODELS.anthropic,
          // Cache the growing tool/result history as well as the static prefix.
          cache_control: { type: "ephemeral" },
          metadata: { user_id: sessionId },
          output_config: {
            effort: resolveModelEffort(
              config.model || DEFAULT_MODELS.anthropic,
              config.effort,
              "anthropic",
            ) as Exclude<ModelEffort, "none">,
          },
          max_tokens: maxTokens,
          betas: [
            ...(anthropicCapability.serverFallback ? ["server-side-fallback-2026-07-01"] : []),
            "compact-2026-01-12",
            "thinking-display-updates-2026-08-18",
            "thinking-binding-controls-2026-08-01",
          ],
          ...(anthropicCapability.serverFallback ? { fallbacks: "default" as const } : {}),
          context_management: {
            edits: [
              {
                type: "compact_20260112",
                trigger: {
                  type: "input_tokens",
                  value: Math.floor(anthropicCapability.maxInputTokens * 0.75),
                },
              },
            ],
          },
          // Claude signs its reasoning for the exact prompt, tools and history before it. A
          // release can change the prompt or a tool under a saved chat, so blocks that no
          // longer match are dropped; an unset behavior can refuse the chat for good.
          // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
          // These models think adaptively by default, so naming the type changes nothing else.
          ...(MODEL_CAPABILITIES[config.model || DEFAULT_MODELS.anthropic]
            ? {
                thinking: {
                  type: "adaptive" as const,
                  block_binding: { prefix_mismatch_behavior: "drop_block" as const },
                  // The notes Opus and Sonnet write between tool calls arrive as
                  // thinking blocks, empty without a display; the agent panel shows them.
                  ...(anthropicCapability.summarizedThinking
                    ? { display: "updates" as const }
                    : {}),
                },
              }
            : {}),
          system: [
            {
              type: "text",
              text: config.systemPrompt ?? AGI_SYSTEM_PROMPT,
              cache_control: { type: "ephemeral", ttl: "1h" },
            },
          ],
          tools,
          ...(textOnly ? { tool_choice: { type: "none" as const } } : {}),
          messages: messages.slice(contextStart),
        },
        { ...(signal ? { signal } : {}), ...(textOnly ? { maxRetries: 0 } : {}) },
      );
      let usage: BetaUsage | undefined;
      try {
        for await (const event of stream) {
          if (firstEventMs === undefined) firstEventMs = performance.now() - startedAt;
          run?.updateProgress();
          if (event.type === "message_start") usage = { ...event.message.usage };
          if (event.type === "message_delta") usage = { ...usage, ...event.usage } as BetaUsage;
          if ((event.type === "message_start" || event.type === "message_delta") && usage)
            recordAnthropicStreamUsage(usage, run, config.model || DEFAULT_MODELS.anthropic);
          if (event.type === "content_block_start") {
            if (event.content_block.type === "tool_use")
              run?.updateProgress("tool", "", event.content_block.name);
            else if (event.content_block.type === "thinking") run?.updateProgress("thinking");
          }
          if (event.type === "content_block_delta" && event.delta.type === "text_delta")
            run?.updateProgress("text", event.delta.text);
          if (event.type === "content_block_delta" && event.delta.type === "thinking_delta")
            run?.updateProgress("thinking", event.delta.thinking);
        }
        const response = await stream.finalMessage();
        responseMs = performance.now() - startedAt;
        recordUsage(anthropicUsage(response.usage), totalUsage);
        return response;
      } catch (error) {
        usageIncomplete = true;
        responseMs = performance.now() - startedAt;
        if (usage) {
          recordUsage(anthropicUsage(usage), totalUsage);
        }
        run?.markUsageIncomplete();
        throw brokenStreamError(error, "anthropic", key);
      } finally {
        requestSignal = undefined;
      }
    };
    const response = await withProviderErrors(
      "anthropic",
      config.apiKey,
      () => import("@anthropic-ai/sdk"),
      () => (textOnly ? requestTextOnly(run, send) : run ? run.request(send) : send()),
    );

    const usage = anthropicUsage(response.usage);
    const hitShare = cacheHitShare(usage);
    const telemetry: LlmRequestTelemetry = {
      provider: "anthropic",
      sessionId,
      model: response.model ?? config.model,
      requestId: response.id,
      requestIndex,
      promptHash,
      catalogHash,
      ...(firstEventMs !== undefined ? { timeToFirstEventMs: firstEventMs } : {}),
      responseMs,
      usage,
      ...(hitShare === undefined ? {} : { cacheHitShare: hitShare }),
      usageIncomplete,
      toolResultTextBytes: toolContent.textBytes,
      imageCount: toolContent.imageCount,
      imagePixels: toolContent.imagePixels,
    };

    if (response.stop_reason === "refusal") {
      takeBackTurn();
      const category = response.stop_details?.category;
      const explanation = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      throw new LlmRefusalError(
        cleanProviderText(
          `The model declined this request${category ? ` (${category})` : ""}. Rephrase the request or choose another model; nothing was executed. ${explanation || response.stop_details?.explanation || ""}`.trim(),
          config.apiKey,
        ),
        usage,
        telemetry,
      );
    }

    // Save assistant response to conversation history
    const content = keptReply(response.content);
    if (content.some((block) => block.type === "compaction" && block.content !== null))
      contextStart = messages.length;
    // A reply can arrive empty, and an empty message would spoil every later request.
    if (content.length) messages.push({ role: "assistant", content });

    if (!["end_turn", "tool_use", "stop_sequence"].includes(response.stop_reason ?? "")) {
      const cutShort = response.stop_reason === "max_tokens";
      const reason = cutShort
        ? "The provider response reached its output limit before completion. Partial tool arguments were not executed."
        : `The model stopped before completing the turn (${response.stop_reason}).`;
      closePending(reason);
      throw new (cutShort ? LlmLengthError : LlmResponseError)(reason, usage, telemetry);
    }
    let text = "";
    const toolCalls: ToolCallItem[] = [];

    for (const block of content) {
      if (block.type === "text") {
        text += block.text;
      } else if (block.type === "tool_use") {
        if (!block.input || typeof block.input !== "object" || Array.isArray(block.input)) {
          closePending("The model returned invalid tool arguments.");
          throw new LlmResponseError(
            `Invalid tool arguments for ${block.name}; expected an object.`,
            usage,
            telemetry,
          );
        }
        toolCalls.push({
          id: block.id,
          name: block.name,
          input: (block.input as Record<string, unknown>) ?? {},
        });
      }
    }

    return {
      text: text.trim(),
      toolCalls,
      usage,
      telemetry,
      assistantMessages: [
        { id: response.id, text: text.trim(), status: response.stop_reason ?? "" },
      ],
      stopReason: response.stop_reason ?? "",
      outcome: "completed",
    };
  }

  return {
    setAvailableTools(_names) {
      // Anthropic has no allowed-tools request field; the advertised catalog
      // stays stable and the host dispatcher denies unavailable tools.
    },
    async sendUserMessage(
      text: string,
      images?: readonly AgentToolImage[],
      { textOnly = false } = {},
    ): Promise<LlmTurnResult> {
      closePending("the previous turn ended before the harness executed it.");
      messages.push({
        role: "user",
        content: images?.length ? anthropicToolContent({ text, images }) : text,
      });
      return step(textOnly);
    },
    appendToolResults(results): void {
      const content: BetaToolResultBlockParam[] = [];
      let textBytes = 0;
      let imageCount = 0;
      let imagePixels = 0;
      for (const r of results) {
        const split = splitToolResult(r.result);
        textBytes += split.text.length;
        for (const image of split.images) {
          imageCount++;
          imagePixels += pngPixels(image.png);
        }
        content.push(anthropicToolResult(r.toolCallId, r.result));
      }
      pendingToolContent = { textBytes, imageCount, imagePixels };
      messages.push({ role: "user", content });
    },
    complete(): Promise<LlmTurnResult> {
      return step();
    },
    recordInterruption(text: string): void {
      closePending(text);
      messages.push({ role: "user", content: userActionText(text) });
    },
    getTranscript(): unknown[] {
      return JSON.parse(JSON.stringify(messages));
    },
    getSessionId(): string {
      return sessionId;
    },
    getUsage(): LlmUsage {
      return { ...totalUsage };
    },
  };
}
