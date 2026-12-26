import { providerSse } from "../../test/provider-stream.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAnthropicConversation,
  createGeminiConversation,
  createLlmConversation,
  createOpenAiConversation,
} from "../src/agent/llmClient.ts";
import { ProviderRequestError } from "../src/agent/providerFailure.ts";
import { DEFAULT_MODELS, MODEL_CAPABILITIES, MODEL_OPTIONS } from "../../src/agent/modelEffort.ts";
import { AGENT_TOOLS } from "../../src/agent/tools.ts";
import { AgentRun } from "../src/agent/agentRun.ts";
import { taskSpendLabel } from "../src/agent/agentTaskPresentation.ts";

test("every selectable model has a tested capability entry", () => {
  for (const option of Object.values(MODEL_OPTIONS).flat())
    assert.ok(MODEL_CAPABILITIES[option.id], `missing capability for ${option.id}`);
});

test("createLlmConversation dispatches each provider with one options shape", async (t) => {
  type Provider = "anthropic" | "openai" | "gemini";
  const requests: { provider: Provider; body: Record<string, unknown> }[] = [];
  let activeProvider: Provider = "anthropic";
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push({ provider: activeProvider, body: JSON.parse(String(init?.body)) });
    const headers = { "content-type": "text/event-stream" };
    if (activeProvider === "anthropic")
      return new Response(
        providerSse("anthropic", {
          id: "anthropic-reply",
          type: "message",
          role: "assistant",
          content: [],
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers },
      );
    if (activeProvider === "openai")
      return new Response(
        providerSse("openai", {
          id: "openai-reply",
          status: "completed",
          usage: { input_tokens: 1, output_tokens: 1 },
          output: [],
        }),
        { headers },
      );
    return new Response(
      providerSse("gemini", {
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      }),
      { headers },
    );
  });

  for (const provider of ["anthropic", "openai", "gemini"] as const) {
    activeProvider = provider;
    let runRequests = 0;
    const run = {
      request: async <T>(send: (signal: AbortSignal, maxTokens: number) => Promise<T>) => {
        runRequests++;
        return send(new AbortController().signal, 1024);
      },
      updateProgress() {},
      recordStreamUsage() {},
      markUsageIncomplete() {},
    } as never;
    const conversation = createLlmConversation({
      config: { provider, model: "test", apiKey: "offline" },
      transcript: [],
      run,
      catalog: [],
      sessionId: `session-${provider}`,
    });
    assert.equal(conversation.getSessionId?.(), `session-${provider}`);
    await conversation.sendUserMessage("hello");
    assert.equal(runRequests, 1, `${provider} receives the same run option`);
  }

  const byProvider: Partial<Record<Provider, Record<string, unknown>>> = {};
  for (const request of requests) byProvider[request.provider] = request.body;
  assert.equal(requests.length, 3);
  assert.ok(Array.isArray(byProvider["anthropic"]?.["messages"]));
  assert.equal(
    (byProvider["anthropic"]?.["metadata"] as { user_id?: string }).user_id,
    "session-anthropic",
  );
  assert.ok(Array.isArray(byProvider["openai"]?.["input"]));
  assert.equal(byProvider["openai"]?.["prompt_cache_key"], "monotio_agi.session.session-openai");
  assert.ok(Array.isArray(byProvider["gemini"]?.["contents"]));
  assert.ok(byProvider["gemini"]?.["systemInstruction"]);
});

test("A text-only continuation disables tools and spends only one provider response", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  let provider: "anthropic" | "gemini" | "openai" = "anthropic";
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    assert.ok(bodies.length <= 3, "commentary must not trigger another request");
    const response =
      provider === "anthropic"
        ? {
            id: "answer",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "The path leads back to the lake." }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        : provider === "gemini"
          ? {
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "The path leads back to the lake." }] },
                  finishReason: "STOP",
                },
              ],
            }
          : {
              id: "commentary",
              status: "completed",
              usage: { input_tokens: 1, output_tokens: 1 },
              output: [
                {
                  type: "message",
                  role: "assistant",
                  phase: "commentary",
                  content: [{ type: "output_text", text: "I’ll check the path.", annotations: [] }],
                },
              ],
            };
    return new Response(providerSse(provider, response), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const replies: (string | undefined)[] = [];
  for (const name of ["anthropic", "gemini", "openai"] as const) {
    provider = name;
    const conversation = createLlmConversation({
      config: { provider, model: "test", apiKey: "offline" },
      catalog: AGENT_TOOLS.slice(0, 1),
    });
    const turn = await conversation.sendUserMessage("Where does this path lead?", undefined, {
      textOnly: true,
    });
    replies.push(turn.text);
  }
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0]?.["tool_choice"], { type: "none" });
  assert.deepEqual(bodies[1]?.["toolConfig"], { functionCallingConfig: { mode: "NONE" } });
  assert.equal(bodies[2]?.["tool_choice"], "none");
  assert.deepEqual(replies, [
    "The path leads back to the lake.",
    "The path leads back to the lake.",
    "",
  ]);
});

test("Continue after Stop does not resend a text-only continuation", async (t) => {
  const entered = Promise.withResolvers<void>();
  const run = new AgentRun("gemini-4-neon", (state) => {
    if (state.status === "paused") run.resume();
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    if (++requests > 1)
      return new Response(
        providerSse("gemini", {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "The path leads back to the lake." }] },
              finishReason: "STOP",
            },
          ],
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    entered.resolve();
    const signal = init!.signal!;
    return new Promise<Response>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  const conversation = createLlmConversation({
    config: { provider: "gemini", model: "gemini-4-neon", apiKey: "offline" },
    run,
  });
  const reply = run.run(() =>
    conversation.sendUserMessage("Where does this path lead?", undefined, { textOnly: true }),
  );
  await entered.promise;
  run.stop();
  await assert.rejects(reply, { name: "AbortError" });
  assert.equal(requests, 1);
});

test("OpenAI reports usage, keeps stable tools and refuses truncated calls before execution", async (t) => {
  const requests: Record<string, unknown>[] = [];
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    count++;
    return new Response(
      providerSse(
        "openai",
        count === 1
          ? {
              id: "one",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              usage: {
                input_tokens: 120,
                output_tokens: 15,
                input_tokens_details: { cached_tokens: 80, cache_write_tokens: 20 },
              },
              output: [
                {
                  type: "function_call",
                  call_id: "partial",
                  name: "write_view",
                  arguments: '{"num":',
                },
              ],
            }
          : {
              id: "two",
              status: "completed",
              usage: {
                input_tokens: 10,
                output_tokens: 2,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              },
              output: [],
            },
      ),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createOpenAiConversation({
    provider: "openai",
    model: "test",
    apiKey: "placeholder",
  });
  conversation.setAvailableTools(["read_view"]);
  await assert.rejects(conversation.sendUserMessage("draw"), /output limit/i);
  assert.deepEqual(conversation.getUsage?.(), {
    input: 120,
    output: 15,
    cachedInput: 80,
    cacheWriteInput: 20,
    ordinaryInput: 20,
  });
  conversation.setAvailableTools(["write_view"]);
  await conversation.sendUserMessage("try a smaller cel");
  assert.deepEqual(requests[0]?.["tools"], requests[1]?.["tools"]);
  assert.deepEqual(requests[0]?.["tool_choice"], {
    type: "allowed_tools",
    mode: "auto",
    tools: [{ type: "function", name: "read_view" }],
  });
  assert.match(JSON.stringify(requests[1]?.["input"]), /not executed/i);
  assert.deepEqual(conversation.getUsage?.(), {
    input: 130,
    output: 17,
    cachedInput: 80,
    cacheWriteInput: 20,
    ordinaryInput: 30,
  });
});

test("Anthropic resumes conversations using the current Messages API contract", async (t) => {
  let headers: Headers | undefined;
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    headers = new Headers(init?.headers);
    body = JSON.parse(String(init?.body));
    return new Response(
      providerSse("anthropic", {
        id: "resumed",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Ready" }],
        usage: { input_tokens: 10, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createAnthropicConversation(
    { provider: "anthropic", model: "claude-opus-5-5", apiKey: "placeholder" },
    [
      { role: "user", content: "Look around" },
      { role: "assistant", content: [{ type: "text", text: "A quiet room" }] },
    ],
  );
  assert.equal((await conversation.sendUserMessage("Continue")).text, "Ready");
  // https://platform.claude.com/docs/en/api/migration-2026-10-21
  assert.equal(headers?.get("anthropic-version"), "2026-10-21");
  for (const parameter of ["temperature", "top_p", "top_k"])
    assert.ok(!Object.hasOwn(body ?? {}, parameter), `${parameter} is no longer accepted`);
  assert.deepEqual(body?.["messages"], [
    { role: "user", content: "Look around" },
    { role: "assistant", content: [{ type: "text", text: "A quiet room" }] },
    { role: "user", content: "Continue" },
  ]);
});

test("Anthropic reports total input including cache and closes unfinished tool turns", async (t) => {
  const requests: Record<string, unknown>[] = [];
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    count++;
    return new Response(
      providerSse("anthropic", {
        id: String(count),
        type: "message",
        role: "assistant",
        stop_reason: count === 1 ? "max_tokens" : "end_turn",
        content:
          count === 1
            ? [{ type: "tool_use", id: "partial", name: "write_view", input: { num: 0 } }]
            : [],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createAnthropicConversation({
    provider: "anthropic",
    model: "test",
    apiKey: "placeholder",
  });
  await assert.rejects(conversation.sendUserMessage("draw"), /output limit/i);
  assert.deepEqual(conversation.getUsage?.(), {
    input: 60,
    output: 5,
    cachedInput: 30,
    cacheWriteInput: 20,
    ordinaryInput: 10,
  });
  await conversation.sendUserMessage("smaller");
  assert.match(JSON.stringify(requests[1]?.["messages"]), /not executed/i);
  const tools = requests[0]?.["tools"] as { name: string; strict?: boolean }[];
  assert.equal(tools.length, AGENT_TOOLS.length);
  // Anthropic strict tools are limited to 20 tools and 16 union parameters and
  // reject numeric constraints; this catalog is sent unconstrained instead.
  assert.ok(tools.every((tool) => !("strict" in tool)));
  assert.match(JSON.stringify(tools), /"maximum":255/);
});

test("Anthropic keeps the full catalog and an annotation-free transcript across phases", async (t) => {
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(
      providerSse("anthropic", {
        id: String(requests.length),
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "done" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createAnthropicConversation({
    provider: "anthropic",
    model: "test",
    apiKey: "placeholder",
  });
  conversation.setAvailableTools(["read_view"]);
  await conversation.sendUserMessage("look around");
  await conversation.sendUserMessage("keep looking");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const tools = request["tools"] as { name: string }[];
    assert.equal(tools.length, AGENT_TOOLS.length, "the advertised catalog never narrows");
    assert.ok(
      tools.every((tool) => !("cache_control" in tool)),
      "tool definitions carry no markers",
    );
    const messages = JSON.stringify(request["messages"]);
    assert.ok(!messages.includes("cache_control"), "history is never annotated");
  }
  // One explicit checkpoint at the end of the static prefix, kept for an
  // hour so a pause between turns does not re-write the catalog and prompt,
  // plus the top-level automatic 5-minute breakpoint that rolls over the
  // conversation tail (a longer entry must precede a shorter one).
  const system = requests[0]?.["system"] as { cache_control?: unknown }[];
  assert.deepEqual(system[0]?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(requests[0]?.["cache_control"], { type: "ephemeral" });
});

test("Anthropic refusal surfaces the category, and the next request leaves out the declined turn", async (t) => {
  // https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
  const requests: Record<string, unknown>[] = [];
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    count++;
    return new Response(
      providerSse("anthropic", {
        id: String(count),
        type: "message",
        role: "assistant",
        stop_reason: count === 1 ? "refusal" : "end_turn",
        stop_details:
          count === 1 ? { type: "refusal", category: "cyber", explanation: "declined" } : null,
        content:
          count === 1
            ? [{ type: "tool_use", id: "refused", name: "write_view", input: { num: 0 } }]
            : [],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createAnthropicConversation({
    provider: "anthropic",
    model: "test",
    apiKey: "placeholder",
  });
  await assert.rejects(conversation.sendUserMessage("draw"), /declined this request \(cyber\)/);
  await conversation.sendUserMessage("try again");
  assert.deepEqual(requests[1]?.["messages"], [{ role: "user", content: "try again" }]);
});

test("uploaded reference art reaches both providers as image blocks", async (t) => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const b64 = "iVBORwECAwQ="; // base64 of the bytes above
  const images = [{ png, caption: "Player-supplied reference for view 0 — red jacket." }];

  const anthropicRequests: Record<string, unknown>[] = [];
  const openAiRequests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body));
    if (url.includes("anthropic")) anthropicRequests.push(body);
    else openAiRequests.push(body);
    return url.includes("anthropic")
      ? new Response(
          providerSse("anthropic", {
            id: "a1",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "done" }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      : new Response(
          providerSse("openai", {
            id: "o1",
            status: "completed",
            output: [],
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
  });

  const anthropic = createAnthropicConversation({
    provider: "anthropic",
    model: "test",
    apiKey: "placeholder",
  });
  await anthropic.sendUserMessage("make the character look like this", images);
  const aMessages = anthropicRequests[0]?.["messages"] as {
    role: string;
    content: { type: string; text?: string; source?: { type: string; data: string } }[];
  }[];
  const aUser = aMessages.at(-1)!;
  assert.equal(aUser.role, "user");
  const aImage = aUser.content.find((block) => block.type === "image");
  assert.ok(aImage, "Anthropic user message carries an image block");
  assert.equal(aImage.source?.type, "base64");
  assert.equal(aImage.source?.data, b64);
  const aCaption = aUser.content.find(
    (block) => block.type === "text" && block.text?.includes("reference"),
  );
  assert.ok(aCaption, "the caption rides beside the image");

  const openAi = createOpenAiConversation({
    provider: "openai",
    model: "test",
    apiKey: "placeholder",
  });
  await openAi.sendUserMessage("make the character look like this", images);
  const oInput = openAiRequests[0]?.["input"] as {
    role: string;
    content: { type: string; text?: string; image_url?: string }[];
  }[];
  const oUser = oInput.at(-1)!;
  assert.equal(oUser.role, "user");
  const oImage = oUser.content.find((block) => block.type === "input_image");
  assert.ok(oImage, "OpenAI user message carries an input_image block");
  assert.equal(oImage.image_url, `data:image/png;base64,${b64}`);
  const oCaption = oUser.content.find(
    (block) => block.type === "input_text" && block.text?.includes("reference"),
  );
  assert.ok(oCaption, "the caption rides beside the image");
});

test("malformed complete tool arguments do not turn into an empty successful call", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        providerSse("openai", {
          id: "bad",
          status: "completed",
          output: [{ type: "function_call", call_id: "bad", name: "write_view", arguments: "{" }],
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const conversation = createOpenAiConversation({
    provider: "openai",
    model: "test",
    apiKey: "placeholder",
  });
  await assert.rejects(conversation.sendUserMessage("draw"), /invalid JSON/i);
  assert.match(JSON.stringify(conversation.getTranscript()), /not executed/i);
});

test("Anthropic accounts for compaction usage in addition to the message", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        providerSse("anthropic", {
          id: "compact",
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 0,
            iterations: [
              {
                type: "compaction",
                input_tokens: 30,
                output_tokens: 7,
                cache_read_input_tokens: 40,
                cache_creation_input_tokens: 50,
                cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 0 },
              },
            ],
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const conversation = createAnthropicConversation({
    provider: "anthropic",
    model: "claude-opus-5-5",
    apiKey: "placeholder",
  });
  await conversation.sendUserMessage("Continue.");
  const usage = conversation.getUsage?.();
  assert.equal(usage?.input, 150);
  assert.equal(usage?.output, 12);
  assert.equal(usage?.cachedInput, 60);
  assert.equal(usage?.cacheWriteInput, 50);
  assert.equal(usage?.cacheWrite5m, 50);
});

for (const provider of ["openai", "anthropic", "gemini"] as const) {
  test(`${provider} legacy interruption records use structured user actions`, () => {
    const config = { provider, model: "test", apiKey: "offline" };
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config)
        : provider === "gemini"
          ? createGeminiConversation(config)
          : createAnthropicConversation(config);
    conversation.recordInterruption!("Cancelled before adoption.");
    const message = conversation.getTranscript().at(-1) as {
      role: string;
      content?: string;
      parts?: { text: string }[];
    };
    assert.equal(message.role, "user");
    const raw = provider === "gemini" ? message.parts![0]!.text : message.content!;
    const event = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(event["format"], "monotio.agi.user-action");
    assert.equal(event["decision"], "interruption");
    assert.equal(event["explanation"], "Cancelled before adoption.");
  });
}

test("Gemini sends x-goog-api-key header, echoes thoughtSignature verbatim, and tracks usage + tools", async (t) => {
  const seenUrls: string[] = [];
  const seenKeys: (string | null)[] = [];
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    seenUrls.push(String(input));
    seenKeys.push(new Headers(init?.headers).get("x-goog-api-key"));
    requests.push(JSON.parse(String(init?.body)));
    const turn = requests.length;
    if (turn === 1) {
      return new Response(
        providerSse("gemini", [
          {
            responseId: "resp-1",
            modelVersion: "gemini-4-neon",
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Inspecting room 1", thought: true }],
                },
              },
            ],
          },
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { name: "read_room", args: { room: 1 } },
                      thoughtSignature: "sig-turn-1",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 12,
              thoughtsTokenCount: 28,
              cachedContentTokenCount: 150,
            },
          },
        ]),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(
      providerSse("gemini", {
        responseId: "resp-2",
        modelVersion: "gemini-4-neon",
        candidates: [
          {
            content: { role: "model", parts: [{ text: "Room 1 verified." }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 260,
          candidatesTokenCount: 8,
          thoughtsTokenCount: 2,
          cachedContentTokenCount: 200,
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  const conversation = createGeminiConversation({
    provider: "gemini",
    model: "gemini-4-neon",
    apiKey: "gm-secret-key",
    effort: "xhigh",
  });
  conversation.setAvailableTools(["read_room"]);
  const first = await conversation.sendUserMessage("Check room 1");
  assert.equal(first.toolCalls.length, 1);
  assert.equal(first.toolCalls[0]!.name, "read_room");
  assert.deepEqual(first.usage, {
    input: 200,
    output: 40,
    cachedInput: 150,
    cacheWriteInput: 0,
    ordinaryInput: 50,
    reasoningOutput: 28,
  });

  conversation.appendToolResults([
    {
      toolCallId: first.toolCalls[0]!.id,
      result: {
        success: true,
        message: "ok",
        images: [{ png: new Uint8Array([137, 80, 78, 71]), caption: "Frame" }],
      },
    },
  ]);
  conversation.setAvailableTools([]);
  const second = await conversation.complete();
  assert.equal(second.text, "Room 1 verified.");
  assert.equal(
    seenUrls.every((u) => !u.includes("gm-secret-key")),
    true,
    "key never in URL",
  );
  assert.deepEqual(seenKeys, ["gm-secret-key", "gm-secret-key"]);
  assert.deepEqual(requests[0]?.["tools"], requests[1]?.["tools"], "tool catalog stays constant");
  assert.equal(
    requests[0]?.["toolConfig"],
    undefined,
    "non-empty allowed tools omit toolConfig so Gemini uses AUTO without hitting VALIDATED grammar limits",
  );
  assert.deepEqual(requests[1]?.["toolConfig"], {
    functionCallingConfig: { mode: "NONE" },
  });
  assert.deepEqual(
    (requests[0]?.["generationConfig"] as { thinkingConfig?: unknown }).thinkingConfig,
    { thinkingLevel: "XHIGH" },
  );
  // thoughtSignature from turn 1 is echoed verbatim in turn 2 contents.
  const secondContents = requests[1]?.["contents"] as { role: string; parts: unknown[] }[];
  assert.match(JSON.stringify(secondContents[1]), /"thoughtSignature":"sig-turn-1"/);
  assert.match(JSON.stringify(secondContents[2]), /"displayName":"read_room-image-1.png"/);
  assert.deepEqual(conversation.getUsage?.(), {
    input: 460,
    output: 50,
    cachedInput: 350,
    cacheWriteInput: 0,
    ordinaryInput: 110,
    reasoningOutput: 30,
  });
});

test("Gemini classifies auth/quota/size HTTP errors and closes pending calls on MAX_TOKENS and SAFETY", async (t) => {
  let mode: "invalid-key" | "quota" | "too-large" | "max-tokens" | "safety" | "ok" = "invalid-key";
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    if (mode === "invalid-key")
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            status: "INVALID_ARGUMENT",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    if (mode === "quota")
      return new Response(
        JSON.stringify({
          error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } },
      );
    if (mode === "too-large")
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "The input token count exceeds the maximum number of tokens allowed.",
            status: "INVALID_ARGUMENT",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    if (mode === "max-tokens")
      return new Response(
        providerSse("gemini", {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "c-max", name: "write_view", args: {} } }],
              },
              finishReason: "MAX_TOKENS",
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (mode === "safety")
      return new Response(
        providerSse("gemini", {
          candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 0 },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    return new Response(
      providerSse("gemini", {
        candidates: [
          { content: { role: "model", parts: [{ text: "Recovered" }] }, finishReason: "STOP" },
        ],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 3 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  const make = () =>
    createGeminiConversation({ provider: "gemini", model: "gemini-4-neon", apiKey: "bad" });

  await assert.rejects(
    make().sendUserMessage("hi"),
    (err: unknown) => err instanceof ProviderRequestError && err.kind === "key",
  );
  mode = "quota";
  await assert.rejects(
    make().sendUserMessage("hi"),
    (err: unknown) => err instanceof ProviderRequestError && err.kind === "rate-limit",
  );
  mode = "too-large";
  await assert.rejects(
    make().sendUserMessage("hi"),
    (err: unknown) => err instanceof ProviderRequestError && err.kind === "too-large",
  );

  const conv = make();
  mode = "max-tokens";
  await assert.rejects(conv.sendUserMessage("draw"), /output limit/i);
  mode = "safety";
  await assert.rejects(conv.sendUserMessage("again"), /declined/i);
  mode = "ok";
  const recovered = await conv.sendUserMessage("smaller");
  assert.equal(recovered.text, "Recovered");
  assert.match(JSON.stringify(requests.at(-1)?.["contents"]), /not executed/i);
});

test("Gemini rejects premature SSE EOF without persisting partial calls, aborts active streams, and scrubs keys", async (t) => {
  let scenario: "eof" | "abort" | "leak" = "eof";
  t.mock.method(globalThis, "fetch", async () => {
    if (scenario === "leak") {
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "API key not valid: gm-secret-text-key",
            status: "INVALID_ARGUMENT",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (scenario === "eof") {
      // Stream ends cleanly without finishReason or blockReason after emitting a partial functionCall.
      return new Response(
        providerSse("gemini", {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "write_view", args: { num: 1 } } }],
              },
            },
          ],
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            providerSse("gemini", {
              candidates: [{ content: { role: "model", parts: [{ text: "Halfway" }] } }],
            }),
          ),
        );
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });

  const eofConv = createGeminiConversation({
    provider: "gemini",
    model: "gemini-4-neon",
    apiKey: "gm-secret-text-key",
  });
  await assert.rejects(
    eofConv.sendUserMessage("draw"),
    /The reply from Google Gemini was cut off\. Try again\./,
  );
  assert.equal(eofConv.getTranscript().length, 1, "partial model turn is not persisted on EOF");

  scenario = "leak";
  await assert.rejects(
    createGeminiConversation({
      provider: "gemini",
      model: "gemini-4-neon",
      apiKey: "  gm-secret-text-key  ",
    }).sendUserMessage("hi"),
    (err: unknown) => {
      assert.ok(err instanceof ProviderRequestError);
      assert.equal(err.kind, "key");
      assert.ok(!err.raw.includes("gm-secret-text-key"), "API key is scrubbed from raw error");
      return true;
    },
  );

  scenario = "abort";
  const abortController = new AbortController();
  const fakeRun = {
    request: <T>(fn: (signal: AbortSignal, maxTokens: number) => Promise<T>) =>
      fn(abortController.signal, 65536),
    updateProgress() {
      abortController.abort(new DOMException("Stopped", "AbortError"));
    },
    recordStreamUsage() {},
    markUsageIncomplete() {},
  };
  const abortConv = createGeminiConversation(
    { provider: "gemini", model: "gemini-4-neon", apiKey: "gm-secret-text-key" },
    undefined,
    fakeRun as never,
  );
  await assert.rejects(abortConv.sendUserMessage("stream"), /Stopped|Abort/i);
});

test("createGeminiConversation preserves fieldViolations in ProviderRequestError.raw without leaking the key", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
          details: [
            {
              fieldViolations: [
                { field: "toolConfig", description: "Too many schemas for gm-secret-detail-key" },
              ],
            },
          ],
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );

  await assert.rejects(
    createGeminiConversation({
      provider: "gemini",
      model: "gemini-4-neon",
      apiKey: "gm-secret-detail-key",
    }).sendUserMessage("hi"),
    (err: unknown) => {
      assert.ok(err instanceof ProviderRequestError);
      assert.equal(err.kind, "general");
      assert.match(err.raw, /toolConfig: Too many schemas for \[key\]/);
      assert.ok(!err.raw.includes("gm-secret-detail-key"));
      return true;
    },
  );
});

test("OpenAI marks telemetry.usageIncomplete when a terminal response omits usage", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        providerSse("openai", {
          id: "no-usage",
          status: "completed",
          output: [
            {
              type: "message",
              id: "m1",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "Done." }],
            },
          ],
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const conv = createOpenAiConversation({
    provider: "openai",
    model: "gpt-5.4",
    apiKey: "sk-test-no-usage",
  });
  const reply = await conv.sendUserMessage("hello");
  assert.equal(reply.telemetry?.usageIncomplete, true);
  assert.equal(reply.usage?.input, 0);
  assert.equal(reply.usage?.output, 0);
});

test("Gemini preserves partial usage reported before an abrupt stream close", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    const chunk = `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "Partial" }] } }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 3 },
    })}\n\n`;
    return new Response(chunk, { headers: { "content-type": "text/event-stream" } });
  });
  const conv = createGeminiConversation({
    provider: "gemini",
    model: "gemini-4-neon",
    apiKey: "gm-test-partial-usage",
  });
  await assert.rejects(conv.sendUserMessage("hello"), /The reply from Google Gemini was cut off/);
  assert.deepEqual(conv.getUsage?.(), {
    input: 25,
    output: 3,
    cachedInput: 0,
    cacheWriteInput: 0,
    ordinaryInput: 25,
  });
});

test("Gemini SSE mid-stream parser error cancels the unfinished reader before releasing lock", async () => {
  let cancelCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {invalid-json\n\n"));
      },
      cancel() {
        cancelCalls++;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    const session = createGeminiConversation(
      {
        provider: "gemini",
        apiKey: "test-key",
        model: "gemini-4-neon",
        systemPrompt: "Test",
      },
      undefined,
      undefined,
      [],
    );
    await assert.rejects(
      () => session.sendUserMessage("hello"),
      /The reply from Google Gemini was cut off/,
    );
    assert.equal(cancelCalls, 1, "unfinished SSE stream must be cancelled once on parse failure");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const provider of ["anthropic", "openai", "gemini"] as const)
  for (const [first, answer, incomplete] of [
    ["got no answer", () => Promise.reject(new TypeError("fetch failed")), true],
    [
      "was refused with 429",
      async () => new Response("{}", { status: 429, headers: { "retry-after": "0" } }),
      false,
    ],
  ] as const)
    test(`${provider}: the spent total ${incomplete ? "says that it may be more" : "is exact"} after a request that ${first} is sent again`, async (t) => {
      const usage = { input_tokens: 100_000, output_tokens: 10 };
      const reply = {
        anthropic: { id: "a", type: "message", role: "assistant", content: [], usage },
        openai: { id: "o", status: "completed", usage, output: [] },
        gemini: {
          candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 10 },
        },
      }[provider];
      let requests = 0;
      t.mock.method(globalThis, "fetch", () =>
        ++requests === 1
          ? answer()
          : Promise.resolve(
              new Response(providerSse(provider, reply), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
      );
      const model = DEFAULT_MODELS[provider];
      let spent = "";
      const run = new AgentRun(model, (state) => (spent = taskSpendLabel(state)));
      const conversation = createLlmConversation({
        config: { provider, model, apiKey: "offline" },
        transcript: [],
        run,
        catalog: [],
        sessionId: "second-try",
      });
      const turn = await run.run(() => conversation.sendUserMessage("hello"));
      assert.equal(requests, 2);
      assert.match(spent, incomplete ? /^\$[\d.]+\+ / : /^\$[\d.]+ /);
      assert.equal(turn.telemetry?.usageIncomplete, incomplete);

      const next = await run.run(() => conversation.sendUserMessage("go on"));
      assert.equal(next.telemetry?.usageIncomplete, false, "the next request is counted in full");
    });
