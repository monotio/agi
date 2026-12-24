import { waitUntil } from "./async.ts";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { AgentRun } from "../src/agent/agentRun.ts";
import { beginProviderTask } from "../src/agent/providerBudget.ts";
import { createAnthropicConversation, createOpenAiConversation } from "../src/agent/llmClient.ts";
import { sseEvent, providerSse } from "../../test/provider-stream.ts";
import { MODEL_CAPABILITIES } from "../../src/agent/modelEffort.ts";
import { validateTranscript } from "../../src/agent/transcript.ts";

beforeEach(() => beginProviderTask(5));

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} Stop aborts the stream and Continue retries without keeping a draft`, async (t) => {
    let requests = 0;
    let aborted = false;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      requests++;
      if (requests > 1)
        return new Response(
          providerSse(
            provider,
            provider === "openai"
              ? {
                  id: "finished",
                  output: [],
                  usage: { input_tokens: 4, output_tokens: 2 },
                }
              : {
                  id: "finished",
                  type: "message",
                  role: "assistant",
                  content: [],
                  usage: { input_tokens: 4, output_tokens: 2 },
                },
          ),
          { headers: { "content-type": "text/event-stream" } },
        );
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                controller.error(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
            const events =
              provider === "openai"
                ? [{ type: "response.output_text.delta", delta: "Discard this draft" }]
                : [
                    {
                      type: "message_start",
                      message: {
                        id: "partial",
                        role: "assistant",
                        content: [],
                        usage: { input_tokens: 10, output_tokens: 1 },
                      },
                    },
                    {
                      type: "content_block_start",
                      index: 0,
                      content_block: { type: "text", text: "" },
                    },
                    {
                      type: "content_block_delta",
                      index: 0,
                      delta: { type: "text_delta", text: "Discard this draft" },
                    },
                    {
                      type: "message_delta",
                      delta: { stop_reason: null },
                      usage: { output_tokens: 2 },
                    },
                    {
                      type: "message_delta",
                      delta: { stop_reason: null },
                      usage: { output_tokens: 3 },
                    },
                  ];
            controller.enqueue(new TextEncoder().encode(events.map(sseEvent).join("")));
            started();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    let paused!: () => void;
    const pause = new Promise<void>((resolve) => {
      paused = resolve;
    });
    const run = new AgentRun(provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5", (state) => {
      if (state.status === "paused") paused();
    });
    const config = { provider, apiKey: "placeholder", model: "gpt-6-sol" };
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config, undefined, undefined, run)
        : createAnthropicConversation(config, undefined, run);
    const work = run.run(() => conversation.sendUserMessage("Hello"));
    void work.catch(() => {});
    try {
      await Promise.race([ready, work]);
      // Drain queued provider events before stopping the still-open response.
      await waitUntil(
        () => run.snapshot().progress?.text === "Discard this draft",
        "the draft did not stream",
      );
      assert.equal(run.snapshot().progress?.text, "Discard this draft");
      run.stop();
      await Promise.race([pause, work]);
      assert.equal(aborted, true);
      assert.equal(requests, 1);
      assert.equal(run.snapshot().progress, null);
      assert.equal(run.snapshot().usageIncomplete, true);
      assert.equal(
        run.snapshot().reportedSpent,
        provider === "anthropic" ? 0.00005 : 0,
        "reported partial usage counts as spent",
      );
      assert.doesNotMatch(JSON.stringify(conversation.getTranscript()), /Discard this draft/);
      run.resume();
      await work;
      assert.equal(requests, 2);
      assert.deepEqual(conversation.getUsage?.(), {
        input: provider === "anthropic" ? 14 : 4,
        output: provider === "anthropic" ? 5 : 2,
        cachedInput: 0,
        cacheWriteInput: 0,
        ordinaryInput: provider === "anthropic" ? 14 : 4,
      });
    } finally {
      run.cancel();
      await work.catch(() => {});
    }
  });

  test(`${provider} streams text before completion and only stores the final response`, async (t) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run = new AgentRun(provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5", () => {});
    const config = { provider, apiKey: "placeholder", model: "gpt-6-sol" };
    let request: Record<string, unknown> = {};
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      request = JSON.parse(String(init.body));
      return new Response(
        new ReadableStream({
          start(c) {
            controller = c;
            started();
          },
        }),
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    });
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config, undefined, undefined, run)
        : createAnthropicConversation(config, undefined, run);
    const work = run.run(() => conversation.sendUserMessage("Hello"));
    void work.catch(() => {});
    await Promise.race([ready, work]);
    const events =
      provider === "openai"
        ? [
            { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
            { type: "response.output_text.delta", delta: "Hello, café" },
          ]
        : [
            {
              type: "message_start",
              message: {
                id: "r",
                role: "assistant",
                type: "message",
                content: [],
                usage: { input_tokens: 10, output_tokens: 0 },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hello, café" },
            },
          ];
    try {
      // Every byte is a separate chunk, including the multi-byte é and SSE delimiters.
      for (const byte of new TextEncoder().encode(events.map(sseEvent).join("")))
        controller.enqueue(Uint8Array.of(byte));
      await waitUntil(
        () => run.snapshot().progress?.text === "Hello, café",
        "the UTF-8 draft did not stream",
      );
      assert.equal(request["stream"], true);
      assert.equal(run.snapshot().progress?.text, "Hello, café");
      assert.equal(conversation.getTranscript().length, 1, "draft output must not enter history");
      const ending =
        provider === "openai"
          ? providerSse(provider, {
              id: "r",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Hello, café" }],
                },
              ],
              usage: { input_tokens: 10, output_tokens: 3 },
            })
          : [
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: 3 },
              },
              { type: "message_stop" },
            ]
              .map(sseEvent)
              .join("");
      controller.enqueue(new TextEncoder().encode(ending));
      controller.close();
      const result = await work;
      assert.equal(result.text, "Hello, café");
      assert.deepEqual(result.toolCalls, []);
      assert.equal(run.snapshot().requests, 1);
      assert.equal(run.snapshot().progress, null);
      assert.equal(conversation.getUsage?.().output, 3);
    } finally {
      run.cancel();
      try {
        controller.close();
      } catch {
        /* Already closed or aborted. */
      }
      await work.catch(() => {});
    }
  });

  test(`${provider} rejects a dropped stream without executing or persisting partial tools`, async (t) => {
    const events =
      provider === "openai"
        ? [
            {
              type: "response.output_item.added",
              item: {
                type: "function_call",
                id: "tool",
                call_id: "call",
                name: "write_words",
                arguments: "",
              },
            },
            {
              type: "response.function_call_arguments.delta",
              item_id: "tool",
              delta: '{"words":["lost"]}',
            },
          ]
        : [
            {
              type: "message_start",
              message: {
                id: "r",
                type: "message",
                role: "assistant",
                content: [],
                usage: { input_tokens: 10, output_tokens: 1 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "call", name: "write_words", input: {} },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: '{"words":["lost"]}' },
            },
          ];
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(events.map(sseEvent).join(""), {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const run = new AgentRun("gpt-6-sol", () => {});
    const config = { provider, apiKey: "placeholder", model: "gpt-6-sol" };
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config, undefined, undefined, run)
        : createAnthropicConversation(config, undefined, run);
    await assert.rejects(
      run.run(() => conversation.sendUserMessage("Write")),
      /was cut off/,
    );
    assert.equal(conversation.getTranscript().length, 1);
    assert.equal(run.snapshot().usageIncomplete, true);
    if (provider === "anthropic") assert.equal(conversation.getUsage?.().input, 10);
  });
}

test("Opus and Sonnet show their thinking between tool calls instead of going quiet", async (t) => {
  // Opus and Sonnet return the notes they write between tool calls as thinking
  // blocks, empty unless a display is requested; the agent panel showed
  // nothing during long turns. The player opens that panel by choice.
  for (const [model, displayed] of [
    ["claude-opus-5-6", true],
    ["claude-sonnet-5-6", true],
    ["claude-opus-5-5", true],
    ["claude-sonnet-5-5", true],
    ["unlisted-model", false],
  ] as const) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    let request: Record<string, unknown> = {};
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      request = JSON.parse(String(init.body));
      return new Response(
        new ReadableStream({
          start(c) {
            controller = c;
            started();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const run = new AgentRun("claude-opus-5-5", () => {});
    const conversation = createAnthropicConversation(
      { provider: "anthropic", apiKey: "placeholder", model },
      undefined,
      run,
    );
    const work = run.run(() => conversation.sendUserMessage("Build the gate."));
    void work.catch(() => {});
    await Promise.race([ready, work]);
    try {
      assert.equal(
        (request["thinking"] as { display?: string } | undefined)?.display,
        displayed ? "updates" : undefined,
      );
      controller.enqueue(
        new TextEncoder().encode(
          [
            {
              type: "message_start",
              message: {
                id: "r",
                role: "assistant",
                type: "message",
                content: [],
                usage: { input_tokens: 10, output_tokens: 0 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "", signature: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "Checking the moat's control lines." },
            },
          ]
            .map(sseEvent)
            .join(""),
        ),
      );
      await waitUntil(() => !!run.snapshot().progress?.text, "the tool explanation did not stream");
      assert.equal(run.snapshot().progress?.text, "Checking the moat's control lines.");
    } finally {
      run.cancel();
      try {
        controller.close();
      } catch {
        // Already closed.
      }
      await work.catch(() => {});
    }
  }
});

test("Responses keeps agent identities and phases separate, and bounds commentary continuation", async (t) => {
  let requests = 0;
  let commentaryOnly = false;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    const output =
      commentaryOnly || requests === 1
        ? [
            {
              type: "message",
              id: `c${requests}`,
              role: "assistant",
              phase: "commentary",
              status: "completed",
              content: [{ type: "output_text", text: "Checking." }],
            },
          ]
        : [
            {
              type: "message",
              id: "final",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [{ type: "output_text", text: "Done." }],
            },
          ];
    return new Response(
      providerSse("openai", {
        id: `r${requests}`,
        output,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const conversation = createOpenAiConversation({
    provider: "openai",
    model: "gpt-6-sol",
    apiKey: "offline",
  });
  const result = await conversation.sendUserMessage("Build");
  assert.equal(requests, 2);
  assert.equal(result.text, "Done.");
  assert.deepEqual(result.assistantMessages, [
    { id: "c1", phase: "commentary", status: "completed", text: "Checking." },
    { id: "final", phase: "final_answer", status: "completed", text: "Done." },
  ]);
  commentaryOnly = true;
  const before = requests;
  await assert.rejects(conversation.sendUserMessage("Continue"), /commentary|final answer/i);
  assert.equal(requests - before, 4);
});
for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} refusal is distinct and preserves the provider explanation without retrying`, async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
      requests++;
      return new Response(
        providerSse(
          provider,
          provider === "openai"
            ? {
                id: "r",
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "refusal", refusal: "I cannot provide that content." }],
                  },
                ],
                usage: { input_tokens: 4, output_tokens: 2 },
              }
            : {
                id: "r",
                role: "assistant",
                type: "message",
                stop_reason: "refusal",
                content: [{ type: "text", text: "I cannot provide that content." }],
                usage: { input_tokens: 4, output_tokens: 2 },
              },
        ),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const run = new AgentRun(provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5", (state) => {
      if (state.status === "paused") run.cancel();
    });
    const config = {
      provider,
      model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
      apiKey: "offline",
    };
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config, [], undefined, run)
        : createAnthropicConversation(config, [], run);
    await assert.rejects(
      run.run(() => conversation.sendUserMessage("Build")),
      (error: unknown) => {
        assert.equal((error as { outcome: string }).outcome, "refused");
        assert.match(String(error), /I cannot provide that content/);
        return true;
      },
    );
    assert.equal(requests, 1);
  });
}

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} reports cumulative stream usage live and pauses the request after it`, async (t) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let ready!: () => void;
    const opened = new Promise<void>((resolve) => {
      ready = resolve;
    });
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              ready();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const config = { provider, model: "gpt-6-sol", apiKey: "test-placeholder" };
    const run = new AgentRun(config.model, () => {}, 1);
    const conversation =
      provider === "openai"
        ? createOpenAiConversation(config, undefined, undefined, run)
        : createAnthropicConversation(config, undefined, run);
    let replied = false;
    const work = run.run(async () => {
      await conversation.sendUserMessage("Build the hall.");
      replied = true;
      await run.checkpoint();
    });
    void work.catch(() => {});
    await opened;
    const emit = (event: Record<string, unknown>) =>
      controller.enqueue(new TextEncoder().encode(sseEvent(event)));
    try {
      emit(
        provider === "openai"
          ? {
              type: "response.in_progress",
              response: {
                id: "usage",
                output: [],
                usage: { input_tokens: 0, output_tokens: 47_000 },
              },
            }
          : {
              type: "message_start",
              message: {
                id: "usage",
                role: "assistant",
                content: [],
                usage: { input_tokens: 0, output_tokens: 47_000 },
              },
            },
      );
      await waitUntil(() => run.snapshot().spent === 0.47, "stream usage did not update live");
      emit(
        provider === "openai"
          ? {
              type: "response.in_progress",
              response: {
                id: "usage",
                output: [],
                usage: { input_tokens: 0, output_tokens: 112_000 },
              },
            }
          : {
              type: "message_delta",
              delta: { stop_reason: null },
              usage: { output_tokens: 112_000 },
            },
      );
      await waitUntil(() => run.snapshot().spent === 1.12, "stream usage did not cross the budget");
      assert.equal(run.snapshot().status, "running");
      controller.enqueue(
        new TextEncoder().encode(
          provider === "openai"
            ? providerSse(provider, {
                id: "usage",
                output: [],
                usage: { input_tokens: 0, output_tokens: 112_000 },
              })
            : sseEvent({
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 112_000 },
              }) + sseEvent({ type: "message_stop" }),
        ),
      );
      controller.close();
      await waitUntil(
        () => run.snapshot().status === "paused",
        "the request after the completed one did not pause",
      );
      assert.equal(replied, true, "the completed reply was used");
      assert.equal(run.snapshot().spent, 1.12);
      run.resume();
      await work;
      assert.equal(run.snapshot().budget, 2);
      assert.equal(conversation.getUsage?.().output, 112_000);
    } finally {
      run.cancel();
      try {
        controller.close();
      } catch {
        /* The completed stream is already closed. */
      }
      await work.catch(() => {});
    }
  });
}

test("a Claude chat goes on after a release or a tool change: reasoning that no longer matches is dropped", async (t) => {
  const seen: { thinking: unknown; betas: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    seen.push({
      thinking: (JSON.parse(String(init.body)) as Record<string, unknown>)["thinking"],
      betas: new Headers(init.headers).get("anthropic-beta") ?? "",
    });
    return new Response(
      providerSse("anthropic", {
        id: "r",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const models = Object.keys(MODEL_CAPABILITIES).filter(
    (model) => MODEL_CAPABILITIES[model]!.provider === "anthropic",
  );
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"])
    assert.ok(models.includes(model), model);
  for (const model of models) {
    await createAnthropicConversation({
      provider: "anthropic",
      apiKey: "placeholder",
      model,
    }).sendUserMessage("Hello");
    const { thinking, betas } = seen.pop()!;
    assert.deepEqual(
      (thinking as { type?: string; block_binding?: unknown }).block_binding,
      { prefix_mismatch_behavior: "drop_block" },
      model,
    );
    assert.equal((thinking as { type?: string }).type, "adaptive");
    assert.match(betas, /thinking-binding-controls-2026-08-01/);
  }
});

test("a tool result that Claude declined to go on from is left out, and its call stays answered", async (t) => {
  // The turn to take back is what the declined request added. A tool call needs a result, so the
  // result stays without its content.
  // https://platform.claude.com/docs/en/build-with-claude/message-threads#after-a-refusal
  const step = [
    { type: "thinking", thinking: "", signature: "signed" },
    { type: "tool_use", id: "read", name: "read_room", input: { room: 1 } },
  ];
  const replies = [
    { stop_reason: "tool_use", content: step },
    {
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "general_harms" },
      content: [
        { type: "thinking", thinking: "", signature: "" },
        { type: "text", text: "Half a reply" },
        { type: "tool_use", id: "declined", name: "read_room", input: { room: 2 } },
      ],
    },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Here is a gate." }] },
  ];
  const sent: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push((JSON.parse(String(init.body)) as { messages: unknown }).messages);
    return new Response(
      providerSse("anthropic", { id: "r", type: "message", role: "assistant", ...replies.shift() }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const config = {
    provider: "anthropic",
    apiKey: "placeholder",
    model: "claude-opus-5-6",
  } as const;
  const conversation = createAnthropicConversation(config);
  await conversation.sendUserMessage("Look around.");
  conversation.appendToolResults([
    { toolCallId: "read", result: { success: true, message: "A trap in the floor." } },
  ]);
  await assert.rejects(conversation.complete(), /declined this request/);
  // The chat can be saved, read again and continued.
  const saved = validateTranscript(conversation.getTranscript(), "anthropic");
  const reopened = createAnthropicConversation(config, saved);
  assert.equal((await reopened.sendUserMessage("Build a gate.")).text, "Here is a gate.");
  assert.deepEqual(sent[2], [
    { role: "user", content: "Look around." },
    { role: "assistant", content: step },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "read",
          is_error: false,
          content: "The result of this call was left out. Read the game to see what it holds now.",
        },
      ],
    },
    { role: "user", content: "Build a gate." },
  ]);
});

test("a Claude reply that another model finished keeps the chat usable", async (t) => {
  // The documented reply after a refusal partway through a stream: the first model's blocks,
  // a fallback block, then the answer of the model that took over.
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/responses
  const replies = [
    [
      { type: "thinking", thinking: "First model", signature: "signed-by-the-first" },
      { type: "text", text: "I will start with the gate. " },
      { type: "tool_use", id: "declined", name: "read_room", input: { room: 1 } },
      {
        type: "fallback",
        from: { model: "claude-fable-5-2" },
        to: { model: "claude-opus-5-5" },
        trigger: { type: "refusal", category: "cyber" },
      },
      { type: "thinking", thinking: "Second model", signature: "signed-by-the-second" },
      { type: "text", text: "Here is the plan." },
      { type: "tool_use", id: "kept", name: "read_room", input: { room: 2 } },
    ],
    [{ type: "text", text: "Done." }],
  ];
  const sent: { role: string; content: unknown }[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push((JSON.parse(String(init.body)) as { messages: (typeof sent)[number] }).messages);
    const content = replies.shift()!;
    return new Response(
      providerSse("anthropic", {
        id: "r",
        type: "message",
        role: "assistant",
        content,
        stop_reason: content.length > 1 ? "tool_use" : "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const config = {
    provider: "anthropic",
    apiKey: "placeholder",
    model: "claude-fable-5-2",
  } as const;
  const conversation = createAnthropicConversation(config);
  const turn = await conversation.sendUserMessage("Build the gate.");
  assert.deepEqual(
    turn.toolCalls.map((call) => call.id),
    ["kept"],
    "a call of the model that declined is never run",
  );
  assert.equal(turn.text, "I will start with the gate. Here is the plan.");
  conversation.appendToolResults([{ toolCallId: "kept", result: { success: true } }]);
  assert.equal((await conversation.complete()).text, "Done.");
  assert.deepEqual(sent[1]![1]!.content, [
    { type: "text", text: "I will start with the gate. " },
    { type: "text", text: "Here is the plan." },
    { type: "tool_use", id: "kept", name: "read_room", input: { room: 2 } },
  ]);
  // The chat can be saved, read again and continued.
  const saved = validateTranscript(conversation.getTranscript(), "anthropic");
  replies.push([{ type: "text", text: "Welcome back." }]);
  const reopened = createAnthropicConversation(config, saved);
  assert.equal((await reopened.sendUserMessage("Go on")).text, "Welcome back.");
});
