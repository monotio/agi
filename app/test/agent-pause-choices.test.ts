/** What a paused task offers when the same request cannot work: other settings, or a new chat. */
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import { AgentSession } from "../src/agent/agentSession.ts";
import { borrowWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import type { AgentTaskRecord } from "../src/project/agentTaskRecords.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { providerFailureDetail } from "../src/agent/providerFailure.ts";
import { waitUntil } from "./async.ts";
import type { LlmConfig } from "../src/agent/llmTypes.ts";
import { pauseActions } from "../src/agent/agentTaskPresentation.ts";
import {
  declined,
  finish,
  installBrowser,
  MODELS,
  scriptProvider,
  write,
  type Step,
} from "./agentTaskFixture.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

const browser = installBrowser();
const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';
const TOO_LONG =
  "This conversation is too long for the model. Continue in a new chat to keep the work.";
const REFUSED_TWICE =
  "Anthropic refused this request twice. Continue in a new chat to keep the work.";
const count = (text: string, part: string) => text.split(part).length - 1;

const settings = {
  provider: "anthropic" as const,
  model: MODELS.anthropic,
  apiKey: "first-key",
  budgetUsd: 5,
};
async function visit(projectId: ProjectId, config: LlmConfig = settings) {
  const session = await browser.open(projectId);
  const agent = borrowWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ ...config }),
  });
  return { session, agent };
}
async function newGame(config: LlmConfig = settings) {
  browser.records.clear();
  const projectId = await browser.addGame();
  return { projectId, ...(await visit(projectId, config)) };
}
type Agent = Awaited<ReturnType<typeof visit>>["agent"];
const changed = (agent: Agent) =>
  agent
    .pending()
    ?.changes()
    .map((change) => change.key);
const record = () => browser.records.get(browser.tasks()[0]!) as AgentTaskRecord | undefined;

test("a request refused twice goes on in a new chat with its edits and without the conversation", async (t) => {
  const { session, agent } = await newGame();
  const script = scriptProvider(t, "anthropic", [
    write(1, LOOK),
    { status: 400 },
    { status: 400 },
    finish,
  ]);
  await assert.rejects(agent.send("Describe the room"));
  assert.equal(agent.task?.pause, "general");
  await assert.rejects(agent.continue());
  assert.equal(agent.task?.reason, REFUSED_TWICE);
  const refused = agent.current().id;
  await agent.continue();
  assert.notEqual(agent.current().id, refused);
  assert.match(script.conversation(3), /Request:\\nDescribe the room/);
  assert.match(script.conversation(3), /staged changes are in place: logic:1\./);
  assert.doesNotMatch(script.conversation(3), /tool_use|tool_result/);
  assert.deepEqual(changed(agent), ["logic:1"]);
  assert.equal(agent.current().messages[0]?.text, "Describe the room");
  assert.equal(agent.chats().length, 1, "the chat that held only this request goes");
  session.dispose();
});

test("a conversation that is too long leaves its earlier messages behind and summarizes them", async (t) => {
  const { session, agent } = await newGame();
  const script = scriptProvider(t, "anthropic", [
    "The lamp is in the cellar.",
    write(1, LOOK),
    { status: 413 },
    finish,
  ]);
  await agent.ask("Where is the lamp?");
  await assert.rejects(agent.send("Say so in the room"));
  assert.equal(agent.task?.reason, TOO_LONG);
  const old = agent.current().id;
  await agent.continue();
  assert.match(script.conversation(3), /Task summary:.*The lamp is in the cellar\./);
  assert.deepEqual(changed(agent), ["logic:1"]);
  assert.deepEqual(
    agent
      .current()
      .messages.filter((message) => message.role === "user")
      .map((m) => m.text),
    ["Say so in the room"],
  );
  agent.resume(old);
  assert.deepEqual(
    agent.current().messages.map((message) => message.text),
    ["Where is the lamp?", "The lamp is in the cellar."],
  );
  assert.notEqual(agent.task?.status, "paused");
  session.dispose();
});

test("a second refusal that names the length says so", async (t) => {
  const { session, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), { status: 400 }, { status: 413 }]);
  await assert.rejects(agent.send("Describe the room"));
  await assert.rejects(agent.continue());
  assert.equal(agent.task?.reason, TOO_LONG);
  session.dispose();
});

test("a key refused twice stays a question about the key", async (t) => {
  const { session, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), { status: 401 }, { status: 401 }]);
  await assert.rejects(agent.send("Describe the room"));
  await assert.rejects(agent.continue());
  assert.equal(agent.task?.pause, "key");
  session.dispose();
});

test("a page that closes while the task moves to its new chat still offers it there", async (t) => {
  const { projectId, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), { status: 413 }, "WAIT"]);
  await assert.rejects(agent.send("Describe the room"));
  await waitUntil(() => record()?.changes.length === 1, "the stop was not stored");
  const before = record()!;
  const old = agent.current().id;
  void agent.continue().catch(() => {});
  await waitUntil(() => record()?.chatId !== old, "the move was not stored");
  await browser.crash();
  // The chats were saved and the task's own record was not.
  browser.records.set(before.projectId, before);
  const script = scriptProvider(t, "anthropic", [finish]);
  const again = await visit(projectId);
  await waitUntil(() => again.agent.task?.status === "paused", "the task did not return");
  assert.notEqual(again.agent.current().id, old);
  await again.agent.continue();
  assert.doesNotMatch(script.conversation(0), /tool_use|tool_result/);
  assert.deepEqual(changed(again.agent), ["logic:1"]);
  again.session.dispose();
});

test("a new key saved while a task is stopped applies to its next request", async (t) => {
  const config = { ...settings };
  const { session, agent } = await newGame(config);
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  config.apiKey = "second-key";
  await agent.continue();
  await work;
  assert.deepEqual(
    script.headers.map((headers) => headers.get("authorization")),
    ["Bearer first-key", "Bearer first-key", "Bearer second-key"],
  );
  assert.equal(script.conversation(2), script.conversation(1));
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

for (const reloaded of [false, true])
  test(`a new key keeps the budget the task started with${reloaded ? ", also after a reload" : ""}; a new budget counts for the next task`, async (t) => {
    const config = { ...settings, budgetUsd: 1 };
    let { projectId, session, agent } = await newGame(config);
    // Each reply costs $0.60.
    scriptProvider(t, "anthropic", [{ status: 401 }, write(1, LOOK), write(1, LOOK), finish], {
      outputTokens: 30_000,
    });
    await assert.rejects(agent.send("Describe the room"));
    assert.equal(agent.task?.pause, "key");
    Object.assign(config, { apiKey: "second-key", budgetUsd: 50 });
    if (reloaded) {
      await waitUntil(() => record() !== undefined, "the stop was not stored");
      await browser.crash();
      ({ session, agent } = await visit(projectId, config));
      await waitUntil(() => agent.task?.status === "paused", "the task did not return");
    }
    const work = agent.continue();
    await waitUntil(() => agent.task?.pause === "budget", "the budget never paused the task");
    assert.equal(agent.task?.budget, 1);
    void agent.continue();
    assert.equal(agent.task?.budget, 2);
    await work;
    session.dispose();
  });

test("a question that failed offers Ask again, which asks it once more in its place", async (t) => {
  const { projectId, session, agent } = await newGame();
  const script = scriptProvider(t, "anthropic", ["OFFLINE", "OFFLINE", "OFFLINE", "A cellar."]);
  await assert.rejects(agent.ask("Where am I?"), /Could not reach Anthropic/);
  assert.equal(agent.unanswered, agent.current().messages[0]?.id);
  assert.notEqual(agent.task?.status, "paused");
  assert.equal(await agent.askAgain(), "A cellar.");
  assert.equal(agent.unanswered, undefined);
  assert.match(script.conversation(-1), /Where am I\?/);
  assert.deepEqual(
    agent.current().messages.map((message) => message.text),
    ["Where am I?", "A cellar."],
  );
  await session.flush();
  session.dispose();
  const again = await visit(projectId);
  assert.equal(count(JSON.stringify(again.agent.current().messages), "Where am I?"), 1);
  again.session.dispose();
});

test("a question that a closed page never answered offers Ask again; an answered one does not", async (t) => {
  const { projectId, agent } = await newGame();
  scriptProvider(t, "anthropic", ["WAIT"]);
  void agent.ask("Where am I?").catch(() => {});
  assert.equal(agent.unanswered, undefined, "it is still being answered");
  await waitUntil(
    () => /Where am I/.test(JSON.stringify(browser.records.get(projectId))),
    "the question was not saved",
  );
  await browser.crash();
  scriptProvider(t, "anthropic", ["A cellar."]);
  const again = await visit(projectId);
  assert.ok(again.agent.unanswered);
  assert.equal(await again.agent.askAgain(), "A cellar.");
  assert.equal(again.agent.unanswered, undefined);
  again.session.dispose();
});

const ROOM = [
  write(2, "return;"),
  { name: "write_picture", input: { room: 2, source: "vis 1\nfill 0,0\nend" } },
];
/** A room that waits because its key was refused after the first step. */
async function pausedRoom(t: TestContext, failure: Step = { status: 401 }) {
  const script = scriptProvider(t, "openai", [ROOM, failure, finish]);
  const session = new AgentSession(
    { provider: "openai", model: MODELS.openai, apiKey: "first-key" },
    () => {},
    createAgentSessionState(),
  );
  const work = session.handle({ op: "room", context: { room: 2, from: 1 } });
  await waitUntil(() => session.task.snapshot().status === "paused", "the room never waited");
  return { session, script, work };
}

test("a room that waits for a key goes on with the new one", async (t) => {
  const { session, script, work } = await pausedRoom(t);
  let stored = 0;
  session.changeSettings(
    { provider: "openai", model: MODELS.openai, apiKey: "second-key" },
    () => stored++,
  );
  assert.equal(stored, 1);
  session.task.resume();
  await work;
  assert.equal(script.headers[2]!.get("authorization"), "Bearer second-key");
  assert.equal(script.conversation(2), script.conversation(1));
});

test("a new game that waits for a key goes on with the new one and the same tools", async (t) => {
  const script = scriptProvider(t, "openai", [write(1, "return;"), { status: 401 }, finish]);
  const session = new AgentSession(
    { provider: "openai", model: MODELS.openai, apiKey: "first-key" },
    () => {},
    createAgentSessionState(),
  );
  const work = session.startGenesis("A quiet garden.");
  await waitUntil(() => session.task.snapshot().status === "paused", "the new game never waited");
  session.changeSettings({ provider: "openai", model: MODELS.openai, apiKey: "second-key" });
  session.task.resume();
  await work;
  assert.equal(script.headers[2]!.get("authorization"), "Bearer second-key");
  assert.deepEqual(script.requests[2]!["tool_choice"], script.requests[1]!["tool_choice"]);
});

test("a room goes on with another model, which reads what was made so far", async (t) => {
  const { session, script, work } = await pausedRoom(t);
  session.changeSettings({ provider: "openai", model: "gpt-6-astra", apiKey: "first-key" });
  session.task.resume();
  await work;
  assert.equal(script.requests[2]!["model"], "gpt-6-astra");
  assert.match(script.conversation(2), /Previous authoring conversation.*write_picture/s);
});

for (const pause of ["during a request", "between two tools"] as const)
  test(`AI settings saved while a room is made wait until it paused ${pause} and goes on`, async (t) => {
    const script = scriptProvider(t, "openai", [
      ROOM,
      ...(pause === "during a request" ? ["WAIT" as const] : []),
      finish,
    ]);
    const next = { provider: "openai" as const, model: "gpt-6-astra", apiKey: "first-key" };
    const session: AgentSession = new AgentSession(
      { provider: "openai", model: MODELS.openai, apiKey: "first-key" },
      (_kind, _text, data) => {
        if (pause === "between two tools" && (data as { tool?: string })?.tool === "write_logic") {
          session.changeSettings(next);
          session.task.stop();
        }
      },
      createAgentSessionState(),
    );
    const work = session.handle({ op: "room", context: { room: 2, from: 1 } });
    if (pause === "during a request") {
      await waitUntil(() => script.requests.length === 2, "the second request never left");
      session.changeSettings(next);
      assert.equal(session.task.snapshot().status, "running", "the save does not stop the room");
      assert.equal(session.getProviderContext().model, MODELS.openai);
      session.task.stop();
    }
    await waitUntil(() => session.task.snapshot().status === "paused", "the room never paused");
    session.task.resume();
    await work;
    assert.deepEqual(
      script.requests.map((request) => request["model"]),
      pause === "during a request"
        ? [MODELS.openai, MODELS.openai, "gpt-6-astra"]
        : [MODELS.openai, "gpt-6-astra"],
    );
    assert.match(script.conversation(-1), /Previous authoring conversation.*write_logic/s);
  });

test("a room that never pauses ends with the model it began with", async (t) => {
  const script = scriptProvider(t, "openai", [ROOM, finish]);
  const session: AgentSession = new AgentSession(
    { provider: "openai", model: MODELS.openai, apiKey: "first-key" },
    (_kind, _text, data) => {
      if ((data as { tool?: string })?.tool === "write_logic")
        session.changeSettings({ provider: "openai", model: "gpt-6-astra", apiKey: "first-key" });
    },
    createAgentSessionState(),
  );
  await session.handle({ op: "room", context: { room: 2, from: 1 } });
  assert.deepEqual(
    script.requests.map((request) => request["model"]),
    [MODELS.openai, MODELS.openai],
  );
  assert.equal(session.savedSettings?.model, "gpt-6-astra", "the next room takes it");
});

test("a declined room or new game offers Continue once another model is saved, and only then", async (t) => {
  const room = await pausedRoom(t, declined("I cannot help with that."));
  assert.equal(room.session.task.snapshot().pause, "refused");
  assert.equal(
    room.session.task.snapshot().reason,
    "The model declined this request. Choose another model in AI settings.",
  );
  room.session.changeSettings({
    provider: "openai",
    model: MODELS.openai,
    apiKey: "second-key",
  });
  assert.equal(pauseActions(room.session.task.snapshot().pause).resume, null);
  room.session.changeSettings({
    provider: "openai",
    model: "gpt-6-astra",
    apiKey: "second-key",
  });
  const { pause, reason } = room.session.task.snapshot();
  assert.equal(pauseActions(pause).resume, "Continue");
  assert.equal(reason, "Stopped. Your work is kept.");
  room.session.task.resume();
  await room.work;
  assert.equal(room.script.requests[2]!["model"], "gpt-6-astra");
});

test("OpenAI's reason for declining reaches Developer activity without the key", async (t) => {
  const { session, agent } = await newGame({
    provider: "openai",
    model: MODELS.openai,
    apiKey: "first-key",
  });
  scriptProvider(t, "openai", [
    declined("I cannot help with that. Bearer first-key first-key sk-proj-abcdefghijklmnop"),
  ]);
  await assert.rejects(agent.send("Describe the room"), (error: Error) => {
    const detail = providerFailureDetail(error);
    assert.match(detail, /I cannot help with that\./);
    assert.doesNotMatch(detail, /first-key|sk-proj-abc/);
    return true;
  });
  session.dispose();
});

test("a declined task in the Agent chat offers Continue while another model is chosen", async (t) => {
  const config = { provider: "openai" as const, model: MODELS.openai, apiKey: "first-key" };
  const { session, agent } = await newGame(config);
  const script = scriptProvider(t, "openai", [
    write(1, LOOK),
    declined("I cannot help with that."),
    finish,
  ]);
  await assert.rejects(agent.send("Describe the room"));
  assert.equal(pauseActions(agent.task?.pause).resume, null);
  config.model = "gpt-6-astra";
  assert.equal(pauseActions(agent.task?.pause).resume, "Continue");
  assert.equal(agent.task?.reason, "Stopped. Your work is kept.");
  config.model = MODELS.openai;
  assert.equal(pauseActions(agent.task?.pause).resume, null);
  config.model = "gpt-6-astra";
  await agent.continue();
  assert.equal(script.requests[2]!["model"], "gpt-6-astra");
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("settings that cannot be stored leave a waiting room as it was", async (t) => {
  const { session, script, work } = await pausedRoom(t);
  const next = { provider: "openai" as const, model: MODELS.openai, apiKey: "second-key" };
  assert.throws(
    () =>
      session.changeSettings(next, () => {
        throw new Error("Storage is full.");
      }),
    /Storage is full/,
  );
  assert.throws(() => session.changeSettings({ ...next, apiKey: " " }), /Connect an API key/);
  session.task.resume();
  await work;
  assert.equal(script.headers[2]!.get("authorization"), "Bearer first-key");
});
