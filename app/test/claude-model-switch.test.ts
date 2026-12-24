/** A Claude chat stays usable when the person changes the model or the key between two messages. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { finish, openGame, write } from "./agentTaskFixture.ts";

interface Block {
  readonly type: string;
  readonly signature?: string;
}
interface ClaudeRequest {
  readonly model: string;
  readonly thinking?: {
    readonly type: string;
    readonly display?: string;
    readonly block_binding?: { readonly prefix_mismatch_behavior: string };
  };
  readonly tool_choice?: { readonly type: string };
  readonly temperature?: number;
  readonly system: readonly { readonly text: string }[];
  readonly tools: unknown;
  readonly messages: readonly { readonly role: string; readonly content: string | Block[] }[];
}

/**
 * Answers and refuses as Anthropic documents it for Opus 5.5 and Opus 5.6. A thinking block is
 * held to the prompt, the tools and the messages before it; one that another model or another
 * account wrote is left out without an error, so it is counted here and never refused.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
 * https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
 * The reply "CUT" is a connection that ends before the answer.
 */
function claudeApi(t: TestContext, replies: (string | { name: string; input: object })[]) {
  const written = new Map<string, { block: string; model: string; key: string; before: string }>();
  const requests: { body: ClaudeRequest; key: string; unread: number }[] = [];
  const refusals: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as ClaudeRequest;
    const headers = new Headers(init.headers);
    const key = headers.get("authorization")!;
    const before = (end: number) =>
      JSON.stringify([
        body.system.map(({ text }) => text),
        body.tools,
        body.messages.slice(0, end),
      ]);
    const drops =
      body.thinking?.block_binding?.prefix_mismatch_behavior === "drop_block" &&
      headers.get("anthropic-beta")!.includes("thinking-binding-controls-2026-08-01");
    const refused: string[] = [];
    if (body.thinking && body.thinking.type !== "adaptive") refused.push("thinking type");
    if (["any", "tool"].includes(body.tool_choice?.type ?? "")) refused.push("forced tool");
    if (body.temperature !== undefined) refused.push("temperature");
    if (body.messages.at(-1)?.role !== "user") refused.push("prefill");
    let unread = 0;
    for (const [index, message] of body.messages.entries())
      for (const block of typeof message.content === "string" ? [] : message.content) {
        if (block.type !== "thinking") continue;
        const source = written.get(block.signature!);
        if (source?.block !== JSON.stringify(block)) refused.push("changed thinking block");
        else if (source.model !== body.model || source.key !== key) unread++;
        else if (source.before !== before(index) && !drops) refused.push("changed history");
      }
    requests.push({ body, key, unread });
    if (refused.length) {
      refusals.push(...refused);
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: refused.join(", ") },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    const reply = replies.shift()!;
    if (reply === "CUT")
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    const thinking = { type: "thinking", thinking: "", signature: `signed-${requests.length}` };
    written.set(thinking.signature, {
      block: JSON.stringify(thinking),
      model: body.model,
      key,
      before: before(body.messages.length),
    });
    return new Response(
      providerSse("anthropic", {
        id: `r${requests.length}`,
        model: body.model,
        type: "message",
        role: "assistant",
        content: [
          thinking,
          typeof reply === "string"
            ? { type: "text", text: reply }
            : { type: "tool_use", id: `call-${requests.length}`, ...reply },
        ],
        stop_reason: typeof reply === "string" ? "end_turn" : "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  return { requests, refusals };
}

function openChat(model: string) {
  const { session } = openGame();
  const config = {
    provider: "anthropic" as const,
    model,
    apiKey: "placeholder-one",
    budgetUsd: 5,
  };
  return {
    session,
    config,
    agent: createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ ...config }),
    }),
  };
}

for (const [older, newer] of [
  ["claude-opus-5-5", "claude-opus-5-6"],
  ["claude-sonnet-5-5", "claude-sonnet-5-6"],
] as const)
  test(`an open chat goes on from ${older} to ${newer} and back, and with another key`, async (t) => {
    const { session, agent, config } = openChat(older);
    const summary = "The gate is planned.";
    const api = claudeApi(t, [
      "First answer.",
      "Second answer.",
      summary,
      "Third answer.",
      "Fourth answer.",
      "Fifth answer.",
      summary,
      "Sixth answer.",
      "Seventh answer.",
    ]);
    const last = () => api.requests.at(-1)!;
    await agent.send("Plan a gate");
    await agent.send("What is next?");

    config.model = newer;
    await agent.send("Go on");
    await agent.send("And then?");
    assert.equal(last().body.model, newer);
    assert.match(JSON.stringify(last().body.messages), /The gate is planned\./);
    assert.match(JSON.stringify(last().body.messages), /signed-4/, "its own thinking goes back");

    // Another account cannot read the thinking; the conversation still goes back whole.
    config.apiKey = "placeholder-two";
    await agent.send("Still there?");
    assert.equal(last().key, "Bearer placeholder-two");
    assert.equal(last().unread, 2);

    config.model = older;
    await agent.send("Back again");
    await agent.send("Done?");
    assert.equal(last().body.model, older);
    assert.equal(last().unread, 0, "no thinking of the newer model is sent to the older one");

    assert.deepEqual(api.refusals, []);
    assert.equal(api.requests.length, 9);
    for (const { body } of api.requests)
      assert.deepEqual(body.thinking, {
        type: "adaptive",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
        display: "updates",
      });
    assert.equal(agent.error, "");
    session.dispose();
  });

for (const [name, change] of [
  ["another key", { apiKey: "placeholder-two" }],
  ["the older model", { model: "claude-opus-5-5" }],
] as const)
  test(`a waiting Opus 5.6 task goes on with ${name} and keeps its edits`, async (t) => {
    const { session, agent, config } = openChat("claude-opus-5-6");
    const api = claudeApi(t, [write(1, "return;\n"), "CUT", finish]);
    await assert.rejects(agent.send("Describe the room"), /was cut off/);
    assert.equal(agent.task?.status, "paused");
    Object.assign(config, change);
    await agent.continue();
    assert.equal(api.requests.length, 3);
    assert.deepEqual(api.refusals, []);
    assert.deepEqual(
      agent
        .pending()
        ?.changes()
        .map(({ key }) => key),
      ["logic:1"],
    );
    session.dispose();
  });
