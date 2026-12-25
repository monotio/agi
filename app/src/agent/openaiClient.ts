import type OpenAI from "openai";
import { validateTranscript } from "../../../src/agent/transcript.ts";
import type { AgentRun } from "./agentRun.ts";
import type { AgentToolImage } from "../../../src/agent/agentState.ts";
import { AGENT_TOOLS, type ToolDefinition } from "../../../src/agent/tools.ts";
import {
  splitToolResult,
  openAiToolContent,
  type OpenAiToolBlock,
} from "../../../src/agent/toolTransport.ts";
import { AGI_SYSTEM_PROMPT } from "../../../src/agent/prompt.ts";
import {
  modelCapability,
  resolveModelEffort,
  DEFAULT_MODELS,
} from "../../../src/agent/modelEffort.ts";
import {
  ProviderRequestError,
  brokenStreamError,
  classifyProviderFailure,
  cleanProviderText,
  requireKey,
} from "./providerFailure.ts";
import { requestTextOnly } from "./textOnlyRequest.ts";
import type {
  AssistantMessage,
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
  cacheHitShare,
  fnv1a,
  getDevBaseUrl,
  openAiUsage,
  pngPixels,
  recordUsage,
  userActionText,
  withProviderErrors,
} from "./llmShared.ts";

/**
 * Creates an OpenAI multi-turn conversation using the modern Responses API
 * with a stable cache routing key and automatic cache breakpoints, plus an
 * explicit breakpoint at every turn's tail (see appendToolResults). The tool
 * catalog is advertised whole for the life of the conversation; a task's
 * narrower list travels as `tool_choice.allowed_tools`, which restricts what
 * the model may call without changing the cached tool definitions. Transcript
 * history is strictly append-only: nothing rewrites an earlier item.
 */
export function createOpenAiConversation(
  config: LlmConfig,
  initialTranscript?: unknown[],
  initialSessionId?: string,
  run?: AgentRun,
  /**
   * A narrower catalog for a scoped session (e.g. the LOGIC editor project
   * agent). Copied at creation and stable for the conversation's life;
   * `setAvailableTools` filters against this list, not the global catalog.
   */
  catalog?: readonly ToolDefinition[],
): UnifiedConversation {
  let client: Promise<OpenAI> | undefined;
  let usageIncomplete = false;
  /** The service may charge for a request whose answer never came, and the SDK sends it again. */
  const noAnswer = (error: unknown): never => {
    usageIncomplete = true;
    run?.markUsageIncomplete();
    throw error;
  };
  const getClient = () =>
    (client ??= import("openai").then(
      ({ default: OpenAI }) =>
        new OpenAI({
          apiKey: config.apiKey,
          baseURL: getDevBaseUrl("/api/openai/v1"),
          dangerouslyAllowBrowser: true,
          // The SDK's own retries (twice, with backoff and retry-after) absorb a
          // transient 429, 5xx or overload before the turn and its staged work fail.
          maxRetries: 2,
          timeout: 600000,
          fetch: (url, init) => fetch(url, init).catch(noAnswer),
        }),
    ));

  // One captured snapshot drives both the advertised wire tools and the
  // allowed-tools name lookup for the whole conversation; caller mutation of
  // the offered records cannot rename or reshape either.
  const catalogForSession = catalog ? catalog.map((tool) => structuredClone(tool)) : AGENT_TOOLS;
  const tools: OpenAI.Responses.Tool[] = catalogForSession.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: true,
  }));
  let allowedNames: readonly string[] | undefined;
  const totalUsage: LlmUsage = { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 };
  const catalogHash = fnv1a(JSON.stringify(tools));
  const promptHash = fnv1a(config.systemPrompt ?? AGI_SYSTEM_PROMPT);
  let requestCount = 0;
  let pendingToolContent = { textBytes: 0, imageCount: 0, imagePixels: 0 };

  const input: OpenAI.Responses.ResponseInputItem[] = Array.isArray(initialTranscript)
    ? JSON.parse(JSON.stringify(validateTranscript(initialTranscript, config.provider, true)))
    : [];
  const sessionId = initialSessionId || crypto.randomUUID();

  let contextStart = Math.max(
    0,
    input.findLastIndex((item) => item.type === "compaction"),
  );

  function closePending(reason: string): void {
    const pending = new Set<string>();
    for (const item of input) {
      if (item.type === "function_call") pending.add(item.call_id);
      else if (item.type === "function_call_output" && item.call_id) pending.delete(item.call_id);
    }
    for (const call_id of pending)
      input.push({
        type: "function_call_output",
        call_id,
        output: JSON.stringify({ success: false, error: `Tool call was not executed: ${reason}` }),
      });
  }

  async function step(commentaryTurns = 0, textOnly = false): Promise<LlmTurnResult> {
    validateTranscript(input, "openai");
    const availableNames = textOnly ? [] : allowedNames;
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
      const client = await getClient();
      const key = (client.apiKey = requireKey("openai", config.apiKey));
      // Use typed SSE events for presentation; only a terminal response may enter history.
      // https://developers.openai.com/api/docs/guides/streaming-responses
      const stream = await client.responses.create(
        {
          stream: true,
          max_output_tokens: maxTokens,
          model: config.model || DEFAULT_MODELS.openai,
          reasoning: {
            effort: resolveModelEffort(
              config.model || DEFAULT_MODELS.openai,
              config.effort,
              "openai",
            ),
          },
          instructions: config.systemPrompt ?? AGI_SYSTEM_PROMPT,
          prompt_cache_key: `monotio_agi.session.${sessionId}`,
          prompt_cache_options: {
            mode: "implicit",
            ttl: "30m",
          },
          tools,
          ...(availableNames
            ? {
                tool_choice: availableNames.length
                  ? {
                      type: "allowed_tools" as const,
                      mode: "auto" as const,
                      tools: availableNames.map((name) => ({ type: "function", name })),
                    }
                  : ("none" as const),
              }
            : {}),
          input: input.slice(contextStart),
          context_management: [
            {
              type: "compaction",
              compact_threshold: Math.floor(
                modelCapability(config.model || DEFAULT_MODELS.openai, "openai").maxInputTokens *
                  0.75,
              ),
            },
          ],
          include: ["reasoning.encrypted_content"],
          store: false,
        },
        { ...(signal ? { signal } : {}), ...(textOnly ? { maxRetries: 0 } : {}) },
      );
      try {
        for await (const event of stream) {
          if (firstEventMs === undefined) firstEventMs = performance.now() - startedAt;
          run?.updateProgress();
          if (
            "response" in event &&
            event.response &&
            "usage" in event.response &&
            event.response.usage
          )
            run?.recordStreamUsage(openAiUsage(event.response.usage));
          if (event.type === "response.output_text.delta") run?.updateProgress("text", event.delta);
          if (event.type === "response.output_item.added") {
            if (event.item.type === "function_call")
              run?.updateProgress("tool", "", event.item.name);
            else if (event.item.type === "reasoning") run?.updateProgress("thinking");
          }
          if (
            event.type === "response.completed" ||
            event.type === "response.incomplete" ||
            event.type === "response.failed"
          ) {
            responseMs = performance.now() - startedAt;
            if (!event.response.usage) {
              usageIncomplete = true;
              run?.markUsageIncomplete();
            }
            recordUsage(openAiUsage(event.response.usage), totalUsage);
            return event.response;
          }
          if (event.type === "error")
            throw new ProviderRequestError(
              classifyProviderFailure({ code: event.code }),
              "openai",
              cleanProviderText(event.message, key),
            );
        }
        throw new Error(
          "The provider stream ended before completing the response. No partial tools were executed.",
        );
      } catch (error) {
        usageIncomplete = true;
        responseMs = performance.now() - startedAt;
        run?.markUsageIncomplete();
        throw brokenStreamError(error, "openai", key);
      }
    };
    const response = await withProviderErrors(
      "openai",
      config.apiKey,
      () => import("openai"),
      () => (textOnly ? requestTextOnly(run, send) : run ? run.request(send) : send()),
    );

    const usage = openAiUsage(response.usage);
    const hitShare = cacheHitShare(usage);
    const telemetry: LlmRequestTelemetry = {
      provider: "openai",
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
    for (const item of response.output) {
      if (item.type === "compaction") contextStart = input.length;
      input.push(item as OpenAI.Responses.ResponseInputItem);
    }
    if (response.status !== "completed") {
      const cutShort = response.incomplete_details?.reason === "max_output_tokens";
      const reason = cutShort
        ? "The provider response reached its output limit before completion. Partial tool arguments were not executed."
        : `The model stopped before completing the turn (${response.incomplete_details?.reason ?? response.status}). ${cleanProviderText(response.error?.message ?? "", config.apiKey)}`;
      closePending(reason);
      throw new (cutShort ? LlmLengthError : LlmResponseError)(reason, usage, telemetry);
    }
    const assistantMessages: AssistantMessage[] = [];
    const refusals: string[] = [];
    const toolCalls: ToolCallItem[] = [];

    for (const item of response.output) {
      // Retain all output items verbatim into input (reasoning, function_call, message)
      // Reasoning and tool linkage travel verbatim into the next request.
      if (item.type === "message" && item.role === "assistant") {
        const text = item.content
          .filter((content) => content.type === "output_text")
          .map((content) => content.text)
          .join("\n");
        assistantMessages.push({
          ...(item.id ? { id: item.id } : {}),
          ...(item.phase ? { phase: item.phase } : {}),
          ...(item.status ? { status: item.status } : {}),
          text,
        });
        for (const content of item.content)
          if (content.type === "refusal") refusals.push(content.refusal);
      } else if (item.type === "function_call") {
        let parsedInput: Record<string, unknown>;
        try {
          parsedInput = JSON.parse(item.arguments);
          if (!parsedInput || typeof parsedInput !== "object" || Array.isArray(parsedInput))
            throw new Error("expected an object");
        } catch {
          closePending(`Invalid JSON arguments for ${item.name}.`);
          throw new LlmResponseError(
            `The model returned invalid JSON arguments for ${item.name}. No tools from this response were executed.`,
            usage,
            telemetry,
          );
        }
        toolCalls.push({
          id: item.call_id || item.id || "",
          name: item.name,
          input: parsedInput,
        });
      }
    }

    if (refusals.length) {
      const reason = cleanProviderText(refusals.join("\n"), config.apiKey);
      closePending(reason);
      throw new LlmRefusalError(reason, usage, telemetry);
    }
    if (
      !textOnly &&
      !toolCalls.length &&
      assistantMessages.length &&
      assistantMessages.every((message) => message.phase === "commentary")
    ) {
      if (commentaryTurns >= 3)
        throw new LlmResponseError(
          "The model returned commentary without a final answer after four responses. Retry the task.",
          usage,
          telemetry,
        );
      const next = await step(commentaryTurns + 1);
      return {
        ...next,
        assistantMessages: [...assistantMessages, ...(next.assistantMessages ?? [])],
      };
    }
    const text = assistantMessages
      .filter((message) => message.phase !== "commentary")
      .map((message) => message.text)
      .join("\n")
      .trim();
    return { text, assistantMessages, toolCalls, usage, telemetry, outcome: "completed" };
  }

  return {
    setAvailableTools(names) {
      allowedNames = names
        ? [...names].filter((name) => catalogForSession.some((tool) => tool.name === name))
        : undefined;
    },
    async sendUserMessage(
      text: string,
      images?: readonly AgentToolImage[],
      { textOnly = false } = {},
    ): Promise<LlmTurnResult> {
      closePending("the previous turn ended before the harness executed it.");
      const content: (OpenAiToolBlock & {
        prompt_cache_breakpoint?: { mode: "explicit" };
      })[] = openAiToolContent({ text, images: images ?? [] });
      content[content.length - 1]!.prompt_cache_breakpoint = { mode: "explicit" };
      input.push({ role: "user", content });
      return step(0, textOnly);
    },
    appendToolResults(results): void {
      let textBytes = 0;
      let imageCount = 0;
      let imagePixels = 0;
      let lastOutput: OpenAI.Responses.ResponseInputItem.FunctionCallOutput | undefined;
      for (const r of results) {
        const split = splitToolResult(r.result);
        textBytes += split.text.length;
        for (const image of split.images) {
          imageCount++;
          imagePixels += pngPixels(image.png);
        }
        lastOutput = {
          type: "function_call_output",
          call_id: r.toolCallId,
          output: openAiToolContent(split),
        };
        input.push(lastOutput);
      }
      // Explicit breakpoint at each turn's tail: implicit caching looks back
      // only ~20 eligible message endings, so a turn with many tool calls
      // pushes the last stable prefix out of the window and the cache sticks
      // at the first request. A marked boundary is always a lookup point
      // (latest 50 explicit breakpoints are always checked) and always writes.
      if (lastOutput && Array.isArray(lastOutput.output) && lastOutput.output.length) {
        lastOutput.output[lastOutput.output.length - 1]!.prompt_cache_breakpoint = {
          mode: "explicit",
        };
      }
      pendingToolContent = { textBytes, imageCount, imagePixels };
    },
    complete(): Promise<LlmTurnResult> {
      return step();
    },
    recordInterruption(text: string): void {
      closePending(text);
      input.push({ role: "user", content: userActionText(text) });
    },
    getTranscript(): unknown[] {
      return JSON.parse(JSON.stringify(input));
    },
    getSessionId(): string {
      return sessionId;
    },
    getUsage(): LlmUsage {
      return { ...totalUsage };
    },
  };
}
