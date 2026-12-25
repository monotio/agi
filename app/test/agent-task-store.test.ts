/** An edit task is stored while it works, so a page that closes loses at most the step in progress. */
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import type { AgentTaskRecord } from "../src/project/agentTaskRecords.ts";
import { clearCachedGame, listStoredProjects } from "../src/project/gameStorage.ts";
import { borrowWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { waitUntil } from "./async.ts";
import {
  finish,
  installBrowser,
  MODELS,
  scriptProvider,
  write,
  type NewGame,
} from "./agentTaskFixture.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

const browser = installBrowser();
const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';
const NOTICE =
  "This browser could not store the unfinished task. Keep this tab open until it finishes.";

const agentOf = (session: ProjectSession) =>
  borrowWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({
      provider: "anthropic",
      model: MODELS.anthropic,
      apiKey: "placeholder",
      budgetUsd: 5,
    }),
  });
async function openAgent(options: NewGame = {}) {
  browser.records.clear();
  const projectId = await browser.addGame(options);
  const session = await browser.open(projectId);
  return { projectId, session, agent: agentOf(session) };
}
const record = () => browser.records.get(browser.tasks()[0]!) as AgentTaskRecord | undefined;
/** Refuse writes of task records for as long as `refuses` says so. */
function refuseRecords(t: TestContext, refuses: (value: AgentTaskRecord) => boolean) {
  const set = browser.records.set.bind(browser.records);
  t.mock.method(browser.records, "set", (key: string, value: AgentTaskRecord) => {
    if (String(key).startsWith("agent-task/") && refuses(value))
      throw new DOMException("Full.", "QuotaExceededError");
    return set(key, value);
  });
}

test("a task is stored when its message is sent and after every step, and goes once the finished chat is saved", async (t) => {
  const { projectId, session, agent } = await openAgent();
  const script = scriptProvider(t, "anthropic", ["WAIT", write(1, LOOK), "WAIT", finish]);
  const work = agent.send("Describe the room");
  await waitUntil(() => browser.tasks().length === 1, "the message stored no task");
  const id = agent.activeRequest!.id;
  // It is no project of its own, and a Project file is made from the game's own body.
  assert.deepEqual(
    (await listStoredProjects()).map((game) => game.projectId),
    [projectId],
  );
  assert.doesNotMatch(JSON.stringify(browser.records.get(projectId)), /monotio\.agi\.agent-task/);
  assert.deepEqual(browser.tasks(), [`agent-task/${projectId}/${id}`]);
  assert.deepEqual(
    [record()!.transcript, record()!.changes, record()!.chatId],
    [null, [], agent.current().id],
  );
  const chats = () =>
    (browser.records.get(projectId) as { chats: { chats: { messages: { id: string }[] }[] } }).chats
      .chats;
  assert.ok(chats().some((chat) => chat.messages.some((message) => message.id === id)));
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  agent.continue();
  await waitUntil(() => record()?.changes.length === 1, "the finished step was not stored");
  assert.deepEqual(record()!.changes, [{ key: "logic:1", before: "return;", content: LOOK }]);
  assert.match(JSON.stringify(record()!.transcript), /Describe the room/);
  await waitUntil(() => script.requests.length === 3, "the second step never started");
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  agent.continue();
  await work;
  assert.deepEqual(browser.tasks(), []);
  assert.ok(agent.pending());
  session.dispose();
});

test("a question that cannot edit is saved in its chat when it is sent, and stores no task", async (t) => {
  const { projectId, session, agent } = await openAgent();
  scriptProvider(t, "anthropic", ["WAIT"]);
  const work = agent.ask("What is here?").catch(() => {});
  await waitUntil(
    () => /What is here/.test(JSON.stringify(browser.records.get(projectId))),
    "the question was not saved",
  );
  assert.deepEqual(browser.tasks(), []);
  agent.cancel();
  await work;
  session.dispose();
});

test("a task that stops with a failure is stored with its work and what it spent", async (t) => {
  const { session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT"], { outputTokens: 30_000 });
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await waitUntil(() => record()?.spend.incomplete === true, "the stop was not stored");
  assert.ok(Math.abs(record()!.spend.amount - 0.6) < 1e-9);
  assert.equal(record()!.spend.budget, 5);
  assert.deepEqual(
    record()!.changes.map((change) => change.key),
    ["logic:1"],
  );
  session.dispose();
});

test("Discard removes the stored task before it saves the chat, whether the task waits or runs", async (t) => {
  const { projectId, session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", write(1, LOOK), "WAIT"]);
  const order: string[] = [];
  const { set, delete: remove } = browser.records;
  t.mock.method(
    browser.records,
    "set",
    function (this: Map<string, unknown>, key: string, value: unknown) {
      if (key === projectId) order.push("chat");
      return set.call(browser.records, key, value);
    },
  );
  t.mock.method(browser.records, "delete", (key: string) => {
    if (key.startsWith("agent-task/")) order.push("task removed");
    return remove.call(browser.records, key);
  });
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await waitUntil(() => browser.tasks().length === 1, "the stop was not stored");
  order.length = 0;
  await agent.cancel();
  assert.equal(order[0], "task removed");
  assert.ok(order.includes("chat"));
  assert.deepEqual(browser.tasks(), []);

  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  order.length = 0;
  agent.cancel();
  await work;
  assert.equal(order[0], "task removed");
  assert.deepEqual(browser.tasks(), []);
  session.dispose();
});

test("a task whose record cannot be removed is not discarded", async (t) => {
  const { session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", write(1, LOOK), "WAIT"]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await waitUntil(() => browser.tasks().length === 1, "the stop was not stored");
  let refuse = true;
  const remove = browser.records.delete.bind(browser.records);
  t.mock.method(browser.records, "delete", (key: string) => {
    if (refuse && key.startsWith("agent-task/")) throw new DOMException("No.", "UnknownError");
    return remove(key);
  });
  const REFUSED = "This browser could not remove the unfinished task. Press Discard again.";
  await agent.cancel();
  assert.equal(agent.error, REFUSED);
  assert.equal(agent.task?.status, "paused");
  refuse = false;
  await agent.cancel();
  assert.equal(agent.error, "");
  assert.deepEqual(browser.tasks(), []);

  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  refuse = true;
  agent.cancel();
  await work;
  assert.equal(agent.error, REFUSED);
  assert.equal(agent.task?.reason, "Stopped. Your work is kept.");
  refuse = false;
  await agent.cancel();
  assert.deepEqual(browser.tasks(), []);
  session.dispose();
});

test("a refused write leaves the task running and says to keep the tab open, until a write succeeds", async (t) => {
  const { session, agent } = await openAgent();
  const script = scriptProvider(t, "anthropic", [
    "WAIT",
    write(1, LOOK),
    "WAIT",
    write(1, "return;"),
    "CUT",
  ]);
  let refuse = true;
  refuseRecords(t, () => refuse);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => agent.notice.includes(NOTICE), "no notice at send");
  const go = async () => {
    agent.stop();
    await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
    agent.continue();
  };
  await waitUntil(() => script.requests.length === 1, "the refused write held the request");
  await go();
  await waitUntil(() => script.requests.length === 3, "the refused write held the next step");
  assert.deepEqual(browser.tasks(), []);
  refuse = false;
  await go();
  await work;
  await waitUntil(() => browser.tasks().length === 1, "the later write did not land");
  await waitUntil(() => !agent.notice.includes(NOTICE), "the notice stayed");
  session.dispose();
});

test("the notice about one unstored task stays while another task is stored, and ends with its own task", async (t) => {
  const { session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", "CUT", "CUT"]);
  refuseRecords(t, (value) => value.changes.length > 0);
  await assert.rejects(agent.send("Describe the room"));
  await waitUntil(() => agent.notice.includes(NOTICE), "no notice for the refused write");
  const first = agent.current().id;
  agent.newChat();
  await assert.rejects(agent.send("Make a cellar"));
  await waitUntil(() => browser.tasks().length === 2, "the second task was not stored");
  await session.flush();
  assert.ok(agent.notice.includes(NOTICE));
  agent.resume(first);
  await agent.cancel();
  assert.ok(!agent.notice.includes(NOTICE));
  session.dispose();
});

test("a store too full for the conversation still takes the work, and a refused step leaves the last good record", async (t) => {
  const { session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [
    write(1, LOOK),
    "WAIT",
    { name: "write_notes", input: { text: "Bright" } },
    "WAIT",
  ]);
  let full = true;
  refuseRecords(
    t,
    (value) =>
      full && (value.transcript !== null || value.changes.some(({ key }) => key === "notes")),
  );
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the work was not stored");
  assert.deepEqual([...agent.notice], []);
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  agent.continue();
  await waitUntil(() => agent.notice.includes(NOTICE), "the last write was not refused");
  assert.equal(record()!.transcript, null);
  assert.deepEqual(
    record()!.changes.map((change) => change.key),
    ["logic:1"],
  );
  full = false;
  agent.cancel();
  await work;
  session.dispose();
});

test("a step whose edits cannot be read back leaves the record of the step before it", async (t) => {
  // Text that is no game test cannot be combined with one the Agent writes.
  const { session, agent } = await openAgent({ parts: { tests: "My own notes" } });
  const script = scriptProvider(t, "anthropic", [
    write(1, LOOK),
    {
      name: "write_game_tests",
      input: {
        mode: "replace",
        names: null,
        tests: [
          {
            name: "Look",
            room: 1,
            spawnX: null,
            spawnY: null,
            steps: [],
            expect: { room: 1 },
            cycleBudget: null,
            rngVersion: null,
            setup: null,
          },
        ],
      },
    },
    "WAIT",
  ]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 3, "the second step never finished");
  await waitUntil(() => record()?.changes.length === 1, "the first step was not stored");
  assert.match(script.conversation(2), /1 game test stored/);
  assert.doesNotMatch(JSON.stringify(record()!.transcript), /1 game test stored/);
  agent.cancel();
  await work;
  session.dispose();
});

test("a task on a built-in game goes along when the game becomes a remix", async (t) => {
  const { projectId, session, agent } = await openAgent({ builtIn: true });
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT"]);
  await assert.rejects(agent.send("Describe the room"), /cut off/);
  await waitUntil(() => browser.tasks().length === 1, "the stop was not stored");
  await session.flush();
  assert.notEqual(session.projectId, projectId);
  await waitUntil(
    () => browser.tasks()[0]!.startsWith(`agent-task/${session.projectId}/`),
    "the task stayed with the built-in game",
  );
  assert.equal(browser.tasks().length, 1);
  assert.equal(record()!.lifetime, session.lifetime);
  session.dispose();
});

test("a task stored before the remix exists moves with it", async (t) => {
  const { projectId, session, agent } = await openAgent({ builtIn: true });
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT"]);
  let refuse = true;
  const set = browser.records.set.bind(browser.records);
  t.mock.method(browser.records, "set", (key: string, value: unknown) => {
    if (refuse && key.startsWith("remix-")) throw new DOMException("Full.", "QuotaExceededError");
    return set(key, value);
  });
  await assert.rejects(agent.send("Describe the room"));
  await waitUntil(() => record()?.changes.length === 1, "the work was not stored");
  assert.ok(browser.tasks()[0]!.startsWith(`agent-task/${projectId}/`));
  refuse = false;
  await session.flush();
  await waitUntil(
    () => browser.tasks()[0]?.startsWith(`agent-task/${session.projectId}/`) === true,
    "the task stayed with the built-in game",
  );
  assert.equal(browser.tasks().length, 1);
  assert.equal(record()!.lifetime, session.lifetime);
  session.dispose();
});

test("removing a game removes its tasks, and a task that still runs elsewhere writes none back", async (t) => {
  const { projectId, session, agent } = await openAgent();
  scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", write(1, "return;"), "WAIT"]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  await clearCachedGame(projectId);
  assert.deepEqual(browser.tasks(), []);
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  agent.steer("Darker");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(browser.tasks(), []);
  agent.cancel();
  await work;
  assert.deepEqual(browser.tasks(), []);
  session.dispose();
});
