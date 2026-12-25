/** Only Discard drops an Agent task's work; everything else that stops it leaves it to Continue. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { waitUntil } from "./async.ts";
import { validateTranscript } from "../../src/agent/transcript.ts";
import {
  MODELS,
  PROVIDERS,
  finish,
  openGame,
  scriptProvider,
  write,
  type Provider,
  type Step,
} from "./agentTaskFixture.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';

function open(provider: Provider = "anthropic", budgetUsd = 5) {
  const game = openGame();
  const config = {
    provider,
    model: MODELS[provider],
    apiKey: "placeholder",
    budgetUsd,
  };
  const agent = createWorkspaceAgent({
    session: game.session,
    profileId: "2.936",
    config: () => ({ ...config }),
  });
  return { ...game, agent, config };
}
const changed = (agent: ReturnType<typeof createWorkspaceAgent>) =>
  agent
    .pending()
    ?.changes()
    .map((change) => change.key);
const count = (text: string, part: string) => text.split(part).length - 1;

for (const provider of PROVIDERS)
  test(`${provider}: a reply cut off halfway keeps the staged edits, and Try again finishes with them`, async (t) => {
    const { session, agent } = open(provider);
    const script = scriptProvider(t, provider, [write(1, LOOK), "CUT", finish]);
    await assert.rejects(agent.send("Describe the room"), /was cut off/);
    assert.equal(agent.busy, false);
    assert.equal(agent.error, "");
    assert.equal(agent.task?.status, "paused");
    assert.equal(agent.task?.pause, "cut-off");
    assert.match(agent.task!.reason, /^The reply from .+ was cut off\. Try again\.$/);
    assert.equal(agent.pending(), null);
    await agent.continue();
    assert.deepEqual(changed(agent), ["logic:1"]);
    assert.match(String(agent.pending()!.changes()[0]!.content), /A bright room/);
    // The same conversation goes on: the request is there once and the edit's result with it.
    assert.equal(script.conversation(-1), script.conversation(1));
    assert.equal(count(script.conversation(-1), "Describe the room"), 1);
    assert.equal(agent.task?.status, "idle");
    validateTranscript(agent.current().transcript, provider);
    session.dispose();
  });

const ODD_ENDINGS: readonly (readonly [string, Provider, Step])[] = [
  [
    "Gemini reports a malformed tool call",
    "gemini",
    {
      reply: {
        candidates: [
          { content: { role: "model", parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" },
        ],
      },
    },
  ],
  [
    "Claude stops for a reason this version does not know",
    "anthropic",
    {
      reply: {
        id: "odd",
        type: "message",
        role: "assistant",
        stop_reason: "new_reason",
        content: [{ type: "text", text: "Half" }],
      },
    },
  ],
  [
    "OpenAI ends a reply early",
    "openai",
    {
      reply: {
        id: "odd",
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        output: [],
      },
    },
  ],
  [
    "a tool call arrives with broken arguments",
    "openai",
    {
      reply: {
        id: "odd",
        output: [{ type: "function_call", call_id: "x", name: "write_logic", arguments: "{oops" }],
      },
    },
  ],
];
for (const [name, provider, ending] of ODD_ENDINGS)
  test(`the work survives when ${name}`, async (t) => {
    const { session, agent } = open(provider);
    scriptProvider(t, provider, [write(1, LOOK), ending, finish]);
    await assert.rejects(agent.send("Describe the room"));
    assert.equal(agent.task?.status, "paused");
    assert.equal(
      agent.task?.reason.replace(/^\w+( \w+)? could/, "X could"),
      "X could not complete the request. Try again.",
    );
    await agent.continue();
    assert.deepEqual(changed(agent), ["logic:1"]);
    validateTranscript(agent.current().transcript, provider);
    session.dispose();
  });

test("a summary that fails when the model changed keeps the message for Try again", async (t) => {
  const { session, agent, config } = open();
  const script = scriptProvider(t, "anthropic", [
    "Hello.",
    { status: 401 },
    write(1, LOOK),
    finish,
  ]);
  await agent.send("Hi");
  config.model = "claude-sonnet-5-5";
  await assert.rejects(agent.send("Describe the room"), /did not accept your API key/);
  assert.equal(agent.task?.status, "paused");
  await agent.continue();
  assert.deepEqual(changed(agent), ["logic:1"]);
  // Continue spends nothing on a summary: the earlier words travel with the request itself.
  assert.equal(script.requests.length, 4);
  assert.match(script.conversation(2), /Request:\\nDescribe the room/);
  session.dispose();
});

test("a task that repeats one step without anything new waits, and Continue finishes it", async (t) => {
  const { session, agent } = open();
  const look = { name: "read_logic", input: { num: 0, offset: null, limit: null } };
  const script = scriptProvider(t, "anthropic", [
    write(1, LOOK),
    ...Array.from({ length: 8 }, () => look),
    finish,
  ]);
  const work = agent.send("Describe the room");
  await waitUntil(() => agent.task?.pause === "repeating", "the repeating task never paused");
  assert.equal(script.requests.length, 9, "nothing more is sent while it waits");
  agent.continue();
  await work;
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("a task taken up again counts what it already spent, and only Continue at the budget adds to it", async (t) => {
  // Each reply costs $0.60 of the $1 budget.
  const { session, agent } = open("anthropic", 1);
  const script = scriptProvider(
    t,
    "anthropic",
    [write(1, LOOK), "CUT", { status: 401 }, write(1, LOOK), finish],
    { outputTokens: 30_000 },
  );
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  const spent = agent.task!.spent;
  assert.ok(Math.abs(spent - 0.6) < 1e-9);
  assert.equal(agent.task!.budget, 1);
  await assert.rejects(agent.continue()!, /did not accept/);
  assert.equal(agent.task!.spent, spent);
  assert.equal(agent.task!.budget, 1);
  const work = agent.continue()!;
  await waitUntil(() => agent.task?.pause === "budget", "the budget never paused the task");
  assert.ok(Math.abs(agent.task!.spent - 1.2) < 1e-9);
  assert.equal(script.requests.length, 4);
  agent.continue();
  await work;
  assert.equal(agent.task!.budget, 2);
  assert.ok(Math.abs(agent.current().messages.at(-1)!.spend!.amount - 1.8) < 1e-9);
  session.dispose();
});

test("Discard drops a waiting task's edits, keeps the chat and frees it for the next message", async (t) => {
  const { session, agent } = open();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", "Hello."]);
  const before = session.model.capture().documentId;
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await agent.cancel();
  assert.equal(agent.task?.status, "idle");
  assert.equal(agent.pending(), null);
  assert.equal(session.model.capture().documentId, before);
  const chat = agent.current();
  assert.equal(chat.messages[0]!.text, "Describe the room");
  validateTranscript(chat.transcript, "anthropic");
  assert.match(JSON.stringify(chat.transcript), /interruption.*discarded.*logic:1/);
  await agent.send("Hi");
  assert.equal(count(script.conversation(-1), "Request:"), 2);
  session.dispose();
});

test("a message sent to a waiting task joins it and lets it go on", async (t) => {
  const { session, agent } = open();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", finish, "Now it is dark."]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await agent.send("Make it dark");
  assert.match(script.conversation(2), /Follow-up for the current task.*Make it dark/);
  assert.equal(count(script.conversation(2), "Request:"), 1);
  assert.deepEqual(changed(agent), ["logic:1"]);
  const message = agent.current().messages.find((entry) => entry.text === "Make it dark")!;
  assert.equal(message.delivery, "received");
  assert.equal(message.taskId, agent.current().messages[0]!.id);
  session.dispose();
});

test("a follow-up whose reply was cut off is sent once more, not lost and not doubled", async (t) => {
  const { session, agent } = open();
  const script = scriptProvider(t, "anthropic", [
    write(1, LOOK),
    "CUT",
    "CUT",
    finish,
    "Now it is dark.",
  ]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await assert.rejects(agent.send("Make it dark"), /cut off/);
  assert.equal(
    agent.current().messages.find((entry) => entry.text === "Make it dark")?.delivery,
    "queued",
  );
  await agent.continue();
  assert.equal(count(script.conversation(3), "Make it dark"), 1);
  session.dispose();
});

test("a question gets a chat of its own while a task waits, and the task stays", async (t) => {
  const { session, agent } = open();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", "It is a room.", finish]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  const task = agent.current().id;
  await agent.submit({ instruction: "What is this?", mode: "play" });
  assert.notEqual(agent.current().id, task);
  assert.equal(agent.current().messages.at(-1)?.text, "It is a room.");
  agent.resume(task);
  assert.equal(agent.task?.status, "paused");
  await agent.continue();
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("a waiting task goes on with another model: the request once more, its edits in place", async (t) => {
  const { session, agent, config } = open();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", finish]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  config.model = "claude-sonnet-5-5";
  await agent.continue();
  assert.equal(script.requests.length, 3);
  assert.equal(script.requests[2]!["model"], "claude-sonnet-5-5");
  assert.match(script.conversation(2), /staged changes are in place: logic:1\./);
  assert.match(script.conversation(2), /Request:\\nDescribe the room/);
  assert.deepEqual(changed(agent), ["logic:1"]);
  assert.equal(agent.chats().length, 1);
  session.dispose();
});

test("a part the creator changed meanwhile makes the result wait for review", async (t) => {
  const { session, edit, agent } = open();
  agent.autoApprove = true;
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", finish]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await edit("logic:1", 'print("Mine");\nreturn;');
  await agent.continue();
  assert.match(String(session.model.capture().read("logic:1")?.content), /Mine/);
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("a part that already equals the Agent's version is not staged again", async (t) => {
  const { session, edit, agent } = open();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", "All done."]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await edit("logic:1", LOOK);
  await agent.continue();
  assert.equal(agent.pending(), null);
  assert.equal(agent.current().messages.at(-1)?.text, "All done.");
  assert.equal(script.requests.length, 3);
  session.dispose();
});

test("unfinished edits may name a missing picture while they wait, and are refused at the end", async (t) => {
  const { session, agent } = open();
  const lacking = write(1, "load.pic(v30);\nset.view(o0, 9);\nreturn;");
  scriptProvider(t, "anthropic", [lacking, "CUT", finish, "I could not finish."]);
  await assert.rejects(agent.send("Add a guard"), /cut off/);
  assert.equal(agent.task?.status, "paused");
  await agent.continue();
  assert.equal(agent.pending(), null);
  assert.match(agent.error, /refers to a part this game does not have|VIEW 9/);
  session.dispose();
});

test("a decision made while a task waits reaches the model, and its result waits for review", async (t) => {
  const { session, agent } = open();
  const script = scriptProvider(t, "anthropic", [
    [write(1, LOOK), finish],
    write(1, LOOK.replace("bright", "dark")),
    "CUT",
    finish,
  ]);
  await agent.send("Describe the room");
  assert.deepEqual(changed(agent), ["logic:1"]);
  await assert.rejects(agent.send("Darker"), /cut off/);
  agent.autoApprove = true;
  await agent.approve();
  assert.match(String(session.model.capture().read("logic:1")?.content), /bright/);
  await agent.continue();
  assert.match(script.conversation(-1), /user-action.*approve/);
  assert.match(String(agent.pending()?.changes()[0]?.content), /dark/);
  session.dispose();
});

test("a review rejected while a task waits keeps the task's result from applying by itself", async (t) => {
  const { session, agent } = open();
  scriptProvider(t, "anthropic", [
    [write(1, LOOK), finish],
    { name: "write_notes", input: { text: "Dark rooms" } },
    "CUT",
    finish,
  ]);
  await agent.send("Describe the room");
  await assert.rejects(agent.send("Write that down"), /cut off/);
  agent.autoApprove = true;
  await agent.reject();
  await agent.continue();
  assert.deepEqual(changed(agent), ["notes"]);
  assert.equal(session.model.capture().read("notes"), undefined);
  session.dispose();
});

const PICTURE = { name: "write_picture", input: { room: 2, source: "vis 1\nfill 0,0\nend" } };
for (const phase of ["a room", "a new game"] as const)
  for (const failure of ["CUT", { status: 401 }] as const)
    test(`${phase} waits when its provider fails after the first step (${failure === "CUT" ? "cut off" : "rejected key"}), and Continue finishes it`, async (t) => {
      const activity: string[] = [];
      const script = scriptProvider(t, "openai", [
        phase === "a room" ? [write(2, "return;"), PICTURE] : [write(1, "return;")],
        failure,
        finish,
      ]);
      const session = new AgentSession(
        { provider: "openai", model: MODELS.openai, apiKey: "placeholder" },
        (kind, message) => {
          if (kind === "error") activity.push(message);
        },
        createAgentSessionState(),
      );
      const work =
        phase === "a room"
          ? session.handle({ op: "room", context: { room: 2, from: 1 } })
          : session.startGenesis("A quiet garden.");
      await waitUntil(() => session.task.snapshot().status === "paused", "the task never paused");
      assert.equal(session.task.snapshot().pause, failure === "CUT" ? "cut-off" : "key");
      assert.match(session.task.snapshot().reason, /OpenAI/);
      assert.equal(activity.filter((entry) => entry.startsWith("[Request]")).length, 1);
      session.task.resume();
      await work;
      assert.equal(script.conversation(2), script.conversation(1));
      assert.equal(session.task.snapshot().status, "idle");
    });

test("a room that made nothing yet reports the failure as before", async (t) => {
  scriptProvider(t, "openai", [{ status: 401 }]);
  const session = new AgentSession(
    { provider: "openai", model: MODELS.openai, apiKey: "placeholder" },
    () => {},
    createAgentSessionState(),
  );
  await assert.rejects(
    session.handle({ op: "room", context: { room: 2, from: 1 } }),
    /OpenAI did not accept your API key/,
  );
});

const REFUSED: Step = {
  reply: { id: "no", type: "message", role: "assistant", stop_reason: "refusal", content: [] },
};
const FIRST_REVIEW: Step = [write(1, LOOK), finish];
const ENDINGS: readonly (readonly [string, Step[]])[] = [
  ["fails", ["CUT"]],
  ["is refused", [REFUSED]],
  [
    "is discarded after its own edits",
    [{ name: "write_notes", input: { text: "Dark rooms" } }, "CUT"],
  ],
  [
    "ends with edits the game cannot hold",
    [write(1, "load.pic(v30);\nset.view(o0, 9);\nreturn;"), "Done."],
  ],
];
for (const [name, steps] of ENDINGS)
  test(`a finished review stays and can be applied when the follow-up ${name}`, async (t) => {
    const { session, agent } = open();
    scriptProvider(t, "anthropic", [FIRST_REVIEW, ...steps]);
    await agent.send("Describe the room");
    const first = agent.pending()!.messageId;
    await agent.send("Darker").catch(() => {});
    if (name.startsWith("is discarded")) await agent.cancel();
    assert.equal(agent.pending()?.messageId, first);
    assert.deepEqual(changed(agent), ["logic:1"]);
    assert.equal(agent.current().pendingReview?.messageId, first);
    assert.equal(agent.busy, false);
    await agent.approve();
    assert.match(String(session.model.capture().read("logic:1")?.content), /A bright room/);
    session.dispose();
  });

test("a declined request waits, and a different message goes on from it", async (t) => {
  const { session, agent } = open();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), REFUSED, finish, "Done."]);
  await assert.rejects(agent.send("Describe the room"), /declined/);
  assert.equal(agent.task?.pause, "refused");
  assert.equal(
    agent.task?.reason,
    "The model declined this request. Send a different message, or choose another model in AI settings.",
  );
  await agent.send("Only the lamp");
  const sent = script.requests[2]!["messages"] as { content: unknown }[];
  assert.ok(sent.every((message) => (message.content as { length: number }).length > 0));
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

for (const provider of PROVIDERS)
  test(`${provider}: a first reply that reaches the length limit waits, and Continue lets it finish`, async (t) => {
    const { session, agent } = open(provider);
    const long: Step = {
      reply:
        provider === "openai"
          ? {
              id: "long",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "The room" }],
                },
              ],
            }
          : provider === "gemini"
            ? {
                candidates: [
                  {
                    content: { role: "model", parts: [{ text: "The room" }] },
                    finishReason: "MAX_TOKENS",
                  },
                ],
              }
            : {
                id: "long",
                type: "message",
                role: "assistant",
                stop_reason: "max_tokens",
                content: [{ type: "text", text: "The room" }],
              },
    };
    scriptProvider(t, provider, [long, long, "The room is bright."]);
    const work = agent.send("What is here?");
    await waitUntil(() => agent.task?.pause === "length", "the first reply never paused");
    assert.equal(
      agent.task?.reason,
      "The reply reached the model's length limit. Continue to let it finish.",
    );
    agent.continue();
    await waitUntil(() => agent.task?.pause === "length", "the second reply never paused");
    agent.continue();
    await work;
    assert.equal(agent.current().messages.at(-1)?.text, "The room is bright.");
    session.dispose();
  });

test("Discard says what stays in the game, without an error", async (t) => {
  const { session, agent } = open();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", "WAIT"]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await agent.cancel();
  assert.deepEqual([...agent.notice], ["Discarded. The game is unchanged."]);
  assert.equal(agent.error, "");
  const work = agent.send("Hi").catch(() => {});
  assert.deepEqual([...agent.notice], []);
  await waitUntil(() => agent.task?.progress != null, "the request never started");
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  agent.cancel();
  await work;
  assert.deepEqual([...agent.notice], ["Discarded. The game is unchanged."]);
  assert.equal(agent.error, "");
  session.dispose();
});

test("Discard says that applied changes stay", async (t) => {
  const { session, agent } = open();
  agent.autoApprove = true;
  scriptProvider(t, "anthropic", [
    {
      name: "propose_changes",
      input: { label: "Notes", changes: [{ key: "notes", content: "Bright" }] },
    },
    "CUT",
  ]);
  await assert.rejects(agent.send("Write notes"), /cut off/);
  assert.equal(session.model.capture().read("notes")?.content, "Bright");
  await agent.cancel();
  assert.deepEqual([...agent.notice], ["Discarded. Changes already applied stay in the game."]);
  session.dispose();
});

test("a message sent after Stop joins the task and lets it go on; at the budget it waits for Continue", async (t) => {
  // Each reply costs $0.24 of the $0.40 budget.
  const { session, agent } = open("anthropic", 0.4);
  const script = scriptProvider(
    t,
    "anthropic",
    [write(1, LOOK), "WAIT", write(1, "return;"), finish],
    { outputTokens: 12_000 },
  );
  const work = agent.send("Describe the room");
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  assert.equal(agent.task?.reason, "Stopped. Your work is kept.");
  agent.steer("Make it dark");
  await waitUntil(() => agent.task?.pause === "budget", "the budget never paused the task");
  assert.equal(script.requests.length, 3);
  // The message replaces the stopped request, so the next reply already knows about it.
  assert.equal(script.conversation(2).split("Make it dark").length - 1, 1);
  agent.steer("Darker");
  assert.equal(agent.task?.status, "paused");
  assert.equal(script.requests.length, 3);
  agent.continue();
  await work;
  assert.match(script.conversation(3), /Darker/);
  session.dispose();
});

for (const provider of PROVIDERS)
  test(`${provider}: messages sent after Stop reach the very next request, once`, async (t) => {
    const { session, agent } = open(provider);
    const script = scriptProvider(t, provider, ["WAIT", "WAIT", "The room is dark."]);
    const work = agent.send("Describe the room");
    for (const [index, text] of ["Make it dark", "Add a lamp"].entries()) {
      await waitUntil(() => script.requests.length === index + 1, "no request left");
      agent.stop();
      await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
      agent.steer(text);
    }
    await work;
    assert.equal(script.requests.length, 3);
    for (const text of ["Describe the room", "Make it dark", "Add a lamp"])
      assert.equal(script.conversation(2).split(text).length - 1, 1, text);
    assert.deepEqual(
      agent.current().messages.flatMap((message) => message.delivery ?? []),
      ["received", "received"],
    );
    session.dispose();
  });
