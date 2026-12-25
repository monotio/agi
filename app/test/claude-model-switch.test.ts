/**
 * A Claude chat stays usable when the person changes the model or the key between two messages,
 * and after Claude declines a request.
 */
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { providerSse } from "../../test/provider-stream.ts";
import { finish, openGame, write } from "./agentTaskFixture.ts";
import { waitUntil } from "./async.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

interface Block {
  readonly type: string;
  readonly signature?: string;
  readonly id?: string;
  readonly tool_use_id?: string;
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
 * The reply "CUT" is a connection that ends before the answer. "DECLINED" stops partway with
 * HALF, and the same model then declines every request that still holds the declined turn.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/responses
 */
const HALF = "Half a reply about the pit.";
function claudeApi(t: TestContext, replies: (string | { name: string; input: object })[]) {
  const written = new Map<string, { block: string; model: string; key: string; before: string }>();
  const requests: { body: ClaudeRequest; key: string; unread: number }[] = [];
  const declinedTurns: { model: string; turn: string }[] = [];
  let edited = 0;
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
        else if (source.before !== before(index)) {
          edited++;
          if (!drops) refused.push("changed history");
        }
      }
    const open = new Set<string>();
    for (const { content } of body.messages)
      for (const block of typeof content === "string" ? [] : content)
        if (block.type === "tool_use") open.add(block.id!);
        else if (block.type === "tool_result" && !open.delete(block.tool_use_id!))
          refused.push("result without its call");
    if (open.size) refused.push("call without its result");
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
    const holdsDeclined = declinedTurns.some(
      ({ model, turn }) =>
        model === body.model && body.messages.some((message) => JSON.stringify(message) === turn),
    );
    const reply = holdsDeclined ? "DECLINED" : replies.shift()!;
    if (reply === "CUT")
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    if (reply === "DECLINED") {
      declinedTurns.push({ model: body.model, turn: JSON.stringify(body.messages.at(-1)) });
      return new Response(
        providerSse("anthropic", {
          id: `r${requests.length}`,
          model: body.model,
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: HALF }],
          stop_reason: "refusal",
          stop_details: { type: "refusal", category: "general_harms", explanation: null },
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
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
  return {
    requests,
    refusals,
    /** How often thinking went back with a changed conversation before it. */
    edited: () => edited,
    /** What the last request said, as text. */
    said: () => JSON.stringify(requests.at(-1)!.body.messages),
  };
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

test("after Claude declines a message, the chat goes on without it and still shows it", async (t) => {
  const { session, agent } = openChat("claude-opus-5-6");
  const api = claudeApi(t, ["The gate is shut.", "DECLINED", "A bridge it is.", "It is wooden."]);
  await agent.send("Describe the gate");
  await assert.rejects(agent.send("Dig a pit"), /declined this request/);
  assert.equal(agent.task?.pause, "refused");

  await agent.send("Build a bridge");
  assert.match(api.said(), /Describe the gate.*signed-1.*The gate is shut\./s);
  assert.match(api.said(), /Request:\\nBuild a bridge/, "the new message is the request");
  assert.doesNotMatch(api.said(), /Dig a pit|Half a reply/);

  await agent.send("Which kind?");
  assert.doesNotMatch(api.said(), /Dig a pit|Half a reply/);
  assert.equal(api.requests.length, 4, "one decline causes no other");
  assert.deepEqual(api.refusals, []);
  assert.equal(api.edited(), 0);
  assert.deepEqual(
    agent
      .current()
      .messages.filter(({ role }) => role === "user")
      .map(({ text }) => text),
    ["Describe the gate", "Dig a pit", "Build a bridge", "Which kind?"],
  );
  session.dispose();
});

test("a task that Claude declines halfway keeps its edits, its request and the steps before", async (t) => {
  const { session, agent } = openChat("claude-opus-5-6");
  const api = claudeApi(t, [write(1, "return;\n"), "DECLINED", finish, "Done."]);
  await assert.rejects(agent.send("Describe the room"), /declined this request/);
  await agent.send("Only the lamp");
  assert.match(api.said(), /Describe the room.*write_logic.*was left out.*Only the lamp/s);
  assert.equal(api.requests.length, 4);
  assert.deepEqual(api.refusals, []);
  assert.equal(api.edited(), 0);
  assert.deepEqual(
    agent
      .pending()
      ?.changes()
      .map(({ key }) => key),
    ["logic:1"],
  );
  session.dispose();
});

test("each message that Claude declines at once is left out of the next one", async (t) => {
  const { session, agent } = openChat("claude-opus-5-6");
  const api = claudeApi(t, ["DECLINED", "DECLINED", write(1, "return;\n"), finish]);
  await assert.rejects(agent.send("Dig a pit"), /declined this request/);
  await assert.rejects(agent.send("A deep one"), /declined this request/);
  assert.equal(agent.task?.pause, "refused");
  await agent.send("Only the lamp");
  assert.match(api.said(), /Request:\\nOnly the lamp/);
  assert.doesNotMatch(api.said(), /Dig a pit|A deep one|Half a reply/);
  assert.equal(api.requests.length, 4);
  assert.deepEqual(api.refusals, []);
  assert.equal(agent.current().pendingReview?.label, "Only the lamp");
  session.dispose();
});

test("a follow-up that Claude declines is left out, and the task keeps its request and edits", async (t) => {
  const { session, agent } = openChat("claude-opus-5-6");
  const api = claudeApi(t, [write(1, "return;\n"), "CUT", "DECLINED", finish, "Done."]);
  await assert.rejects(agent.send("Describe the room"), /was cut off/);
  await assert.rejects(agent.send("Add a pit"), /declined this request/);
  await agent.send("Only the lamp");
  assert.match(api.said(), /Describe the room.*write_logic.*Only the lamp/s);
  assert.doesNotMatch(api.said(), /Add a pit|Half a reply/);
  assert.equal(api.requests.length, 5);
  assert.deepEqual(api.refusals, []);
  assert.equal(api.edited(), 0);
  assert.deepEqual(
    agent
      .pending()
      ?.changes()
      .map(({ key }) => key),
    ["logic:1"],
  );
  session.dispose();
});

test("another model gets the whole request that Claude declined", async (t) => {
  const { session, agent, config } = openChat("claude-opus-5-6");
  const api = claudeApi(t, ["DECLINED", "Here is the pit."]);
  await assert.rejects(agent.send("Dig a pit"), /declined this request/);
  config.model = "claude-opus-5-5";
  await agent.continue();
  assert.equal(api.requests.at(-1)!.body.model, "claude-opus-5-5");
  assert.match(api.said(), /Request:\\nDig a pit/);
  assert.doesNotMatch(api.said(), /Half a reply/);
  session.dispose();
});

test("a question that Claude declines is left out of the next one", async (t) => {
  const { session, agent } = openChat("claude-opus-5-6");
  const api = claudeApi(t, ["DECLINED", "By the gate."]);
  await assert.rejects(agent.ask("How deep is the pit?"), /declined this request/);
  assert.equal(await agent.ask("Where am I?"), "By the gate.");
  assert.doesNotMatch(api.said(), /How deep|Half a reply/);
  assert.equal(api.requests.length, 2);
  assert.deepEqual(api.refusals, []);
  session.dispose();
});

test("a room that Claude declines halfway goes on with another Claude model, which reads the request", async (t) => {
  const api = claudeApi(t, [
    write(2, "return;"),
    { name: "write_picture", input: { room: 2, source: "vis 1\nfill 0,0\nend" } },
    "DECLINED",
    finish,
  ]);
  const config = { provider: "anthropic", apiKey: "placeholder" } as const;
  const room = new AgentSession(
    { ...config, model: "claude-opus-5-6" },
    () => {},
    createAgentSessionState(),
  );
  const work = room.handle({ op: "room", context: { room: 2, from: 1 } });
  await waitUntil(() => room.task.snapshot().status === "paused", "the room never waited");
  assert.equal(room.task.snapshot().pause, "refused");
  const request = JSON.stringify(api.requests[0]!.body.messages[0]!.content).slice(1, 60);
  room.changeSettings({ ...config, model: "claude-opus-5-5" });
  room.task.resume();
  await work;
  assert.equal(api.requests.at(-1)!.body.model, "claude-opus-5-5");
  assert.ok(api.said().includes(JSON.stringify(request).slice(1, -1)), "the room's request");
  assert.match(api.said(), /write_picture.*was left out/s);
  assert.doesNotMatch(api.said(), /Half a reply/);
  assert.deepEqual(api.refusals, []);
});
