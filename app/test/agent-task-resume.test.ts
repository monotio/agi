/** A task outlives its page: a reload, a crash, another tab, another chat or another game. */
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import type { AgentTaskRecord } from "../src/project/agentTaskRecords.ts";
import { borrowWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { clearCachedGame } from "../src/project/gameStorage.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { waitUntil } from "./async.ts";
import {
  finish,
  installBrowser,
  MODELS,
  PROVIDERS,
  scriptProvider,
  write,
  type NewGame,
  type Provider,
  type Step,
} from "./agentTaskFixture.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

const browser = installBrowser();
const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';
const CLOSED = "This stopped before it finished. Your work is kept.";
const ELSEWHERE = "The Agent is working on this game in another tab.";

type Agent = ReturnType<typeof borrowWorkspaceAgent>;
const agentOf = (session: ProjectSession, provider: Provider = "anthropic", budgetUsd = 5) =>
  borrowWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider, model: MODELS[provider], apiKey: "placeholder", budgetUsd }),
  });
/** Open the game in this page, as a visit or a reload does. */
async function visit(projectId: ProjectId, provider?: Provider, budgetUsd?: number) {
  const session = await browser.open(projectId);
  return { session, agent: agentOf(session, provider, budgetUsd) };
}
async function newGame(options: NewGame = {}, provider?: Provider, budgetUsd?: number) {
  browser.records.clear();
  const projectId = await browser.addGame(options);
  return { projectId, ...(await visit(projectId, provider, budgetUsd)) };
}
const record = () => browser.records.get(browser.tasks()[0]!) as AgentTaskRecord | undefined;
const waiting = (agent: Agent) =>
  waitUntil(() => agent.task?.status === "paused", "the task does not wait");
const changed = (agent: Agent) =>
  agent
    .pending()
    ?.changes()
    .map((change) => change.key);

/** The page crashes while the reply after the first step is on its way. */
async function crashAfterStep(
  t: TestContext,
  steps: Parameters<typeof scriptProvider>[2],
  options: { provider?: Provider; budgetUsd?: number; game?: NewGame; cost?: number } = {},
) {
  const page = await newGame(options.game, options.provider, options.budgetUsd);
  const script = scriptProvider(
    t,
    options.provider ?? "anthropic",
    [write(1, LOOK), "WAIT", ...steps],
    options.cost === undefined ? {} : { outputTokens: options.cost },
  );
  void page.agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  await browser.crash();
  return { ...page, script };
}

for (const provider of PROVIDERS)
  test(`${provider}: after a crash the task waits in its chat, and Continue finishes the same conversation`, async (t) => {
    const { projectId, script } = await crashAfterStep(t, [finish], { provider });
    const { session, agent } = await visit(projectId, provider);
    await waiting(agent);
    assert.equal(agent.task!.reason, CLOSED);
    assert.equal(agent.current().messages[0]?.text, "Describe the room");
    assert.equal(agent.busy, false);
    await agent.continue();
    assert.equal(script.conversation(2), script.conversation(1));
    assert.deepEqual(changed(agent), ["logic:1"]);
    assert.deepEqual(browser.tasks(), []);
    session.dispose();
  });

test("a task cut off before its first step sends its request again", async (t) => {
  const { projectId, agent: first } = await newGame();
  const script = scriptProvider(t, "anthropic", ["WAIT", write(1, LOOK), finish]);
  void first.send("Describe the room").catch(() => {});
  await waitUntil(() => browser.tasks().length === 1, "the message stored no task");
  await browser.crash();
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await agent.continue();
  assert.equal(script.conversation(1).split("Describe the room").length - 1, 1);
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("a reply that was paid for before the crash still counts, and at the budget Continue asks first", async (t) => {
  // Each reply costs $0.60 of the $0.50 budget.
  const { projectId, agent: first } = await newGame({}, "anthropic", 0.5);
  const steps = [write(1, LOOK), write(1, LOOK), finish];
  const script = scriptProvider(t, "anthropic", steps, { outputTokens: 30_000 });
  void first.send("Describe the room").catch(() => {});
  await waitUntil(() => first.task?.pause === "budget", "the budget never paused the task");
  await waitUntil(() => (record()?.spend.amount ?? 0) > 0, "what the task spent was not stored");
  await browser.crash();
  const { session, agent } = await visit(projectId, "anthropic", 0.5);
  await waiting(agent);
  assert.ok(Math.abs(agent.task!.spent - 0.6) < 1e-9);
  const work = agent.continue()!;
  await waitUntil(() => agent.task?.pause === "budget", "Continue spent past the budget");
  assert.equal(script.requests.length, 1);
  let done = false;
  void work.finally(() => (done = true));
  await waitUntil(() => {
    if (agent.task?.status === "paused") void agent.continue();
    return done;
  }, "the task never finished");
  assert.ok(Math.abs(agent.current().messages.at(-1)!.spend!.amount - 1.8) < 1e-9);
  session.dispose();
});

test("the reply that crossed the budget is used before the pause, so a closed page does not pay for it again", async (t) => {
  const { projectId, agent: first } = await newGame({}, "anthropic", 0.5);
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), finish], { outputTokens: 30_000 });
  void first.send("Describe the room").catch(() => {});
  await waitUntil(() => first.task?.pause === "budget", "the budget never paused the task");
  await waitUntil(() => record()?.changes.length === 1, "the paid step was not stored");
  await browser.crash();
  const { session, agent } = await visit(projectId, "anthropic", 0.5);
  await waiting(agent);
  const work = agent.continue()!;
  await waitUntil(() => agent.task?.pause === "budget", "Continue spent past the budget");
  void agent.continue();
  await work;
  assert.equal(script.requests.length, 2);
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("Stop while a reply that reached the budget is used leaves only Continue to spend more", async (t) => {
  const { session, agent } = await newGame({}, "anthropic", 0.5);
  const script = scriptProvider(
    t,
    "anthropic",
    [[write(1, LOOK), write(1, "return;")], write(1, LOOK), finish],
    { outputTokens: 30_000 },
  );
  const stopAsToolsStart = agent.subscribe(() => {
    if (script.requests.length !== 1 || agent.progress.length < 2) return;
    stopAsToolsStart();
    agent.stop();
  });
  void agent.send("Describe the room").catch(() => {});
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused the task");
  assert.match(agent.task!.reason!, /Continue adds another task budget/);
  agent.steer("Darker");
  assert.equal(agent.task!.status, "paused", "a message went on past the budget");
  assert.equal(agent.task!.budget, 0.5);
  void agent.continue();
  await waitUntil(() => script.requests.length === 2, "Continue sent nothing");
  await agent.cancel();
  session.dispose();
});

test("Discard after a reload removes the task for good, and the chat stays", async (t) => {
  const { projectId } = await crashAfterStep(t, []);
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await agent.cancel();
  assert.deepEqual([...agent.notice], ["Discarded. The game is unchanged."]);
  assert.deepEqual(browser.tasks(), []);
  session.dispose();
  const again = await visit(projectId);
  await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: nothing may appear
  assert.notEqual(again.agent.task?.status, "paused");
  assert.equal(again.agent.current().messages[0]?.text, "Describe the room");
  again.session.dispose();
});

test("a second tab leaves a running task alone, and shows it once the first tab has closed", async (t) => {
  const { projectId, session: first, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  void agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  const session = await browser.openTab(projectId);
  const second = { session, agent: agentOf(session) };
  await waitUntil(() => second.agent.notice.includes(ELSEWHERE), "the second tab says nothing");
  assert.notEqual(second.agent.task?.status, "paused");
  second.session.dispose();
  assert.equal(browser.tasks().length, 1);
  first.dispose();
  const third = await visit(projectId);
  await waiting(third.agent);
  assert.equal(third.agent.notice.includes(ELSEWHERE), false);
  await third.agent.continue();
  assert.deepEqual(changed(third.agent), ["logic:1"]);
  third.session.dispose();
});

test("a refused draft save leaves the Agent working until the next tab can take the game", async (t) => {
  const { projectId, session, agent } = await newGame();
  t.after(() => session.dispose());
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  void agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  const drafts = session.drafts();
  await drafts.ready;
  const set = browser.records.set.bind(browser.records);
  const refusal = t.mock.method(browser.records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/notes`)
      throw new DOMException("Full", "QuotaExceededError");
    return set(key, value);
  });
  drafts.stage([{ key: "notes", content: "Typed here" }]);
  assert.equal(await session.handOver(), false);
  assert.equal(agent.busy, true);
  assert.equal(agent.canSteer, true);
  assert.deepEqual(drafts.changes(), [{ key: "notes", content: "Typed here" }]);
  refusal.mock.restore();
  drafts.stage([{ key: "notes", content: "Typed later" }]);
  assert.equal(await session.handOver(), true);
  const next = await browser.openTab(projectId);
  t.after(() => next.dispose());
  await next.drafts().ready;
  assert.deepEqual(next.drafts().changes(), [{ key: "notes", content: "Typed later" }]);
  const other = agentOf(next);
  await waiting(other);
  await other.continue();
  assert.deepEqual(changed(other), ["logic:1"]);
});

test("a game that another tab opens takes a running task along, and Continue finishes it there", async (t) => {
  const { projectId, session: first, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  void agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  // The other tab reads the game once this answers, so nothing may still be on its way.
  assert.equal(await first.handOver(), true);
  assert.equal(first.closed, true);
  assert.equal(agent.busy, false);
  const session = await browser.openTab(projectId);
  const second = { session, agent: agentOf(session) };
  await waiting(second.agent);
  assert.deepEqual([...second.agent.notice], []);
  await second.agent.continue();
  assert.deepEqual(changed(second.agent), ["logic:1"]);
  // The tab that gave the game up saves nothing more of it.
  await assert.rejects(first.saveChats(first.chats()));
  assert.equal(session.saveStatus().state, "saved");
  session.dispose();
});

test("the Agent in a tab that gave the game up saves no chat and reports no failed save", async (t) => {
  browser.records.clear();
  const projectId = await browser.addGame();
  const older = await browser.open(projectId);
  assert.equal(await older.handOver(), true);
  const saves = t.mock.method(older, "saveChats");
  // Its first look at the Agent starts an empty chat, and New chat and the chat list still work.
  const agent = agentOf(older);
  const first = agent.current().id;
  agent.newChat();
  agent.resume(first);
  await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: nothing may appear
  assert.equal(agent.chatSaveError, "");
  assert.equal(agent.error, "");
  assert.deepEqual([...agent.progress], []);
  assert.equal(agent.current().id, first);
  assert.equal(saves.mock.callCount(), 0);
});

test("a chat that was being saved when the game closed here reports no failed save", async () => {
  const { session, agent } = await newGame();
  await session.flush();
  agent.newChat();
  session.dispose();
  await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: nothing may appear
  assert.equal(agent.chatSaveError, "");
  assert.deepEqual([...agent.progress], []);
});

/** The browser refuses to store a running task, and another tab asks for the game. */
async function refusedTask(t: TestContext) {
  const page = await newGame();
  const set = browser.records.set.bind(browser.records);
  const refusal = t.mock.method(browser.records, "set", (key: string, value: unknown) => {
    if (key.startsWith("agent-task/")) throw new DOMException("Full.", "QuotaExceededError");
    return set(key, value);
  });
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  void page.agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  await page.session.drafts().ready;
  page.session.drafts().stage([{ key: "logic:2", content: "return; // Typed last" }]);
  assert.equal(await page.session.handOver(), false);
  assert.equal(page.agent.task?.status, "paused");
  return { ...page, refusal };
}

test("a task the browser cannot store stays in its tab when another tab opens the game", async (t) => {
  const { projectId, session: first, agent } = await refusedTask(t);
  assert.match(agent.notice.join(), /could not store the unfinished task/);
  // The other tab opens the game all the same, with every word that was typed here.
  const other = await browser.openTab(projectId);
  await other.drafts().ready;
  assert.equal(other.drafts().changes()[0]?.content, "return; // Typed last");
  other.dispose();
  await agent.continue();
  assert.deepEqual(changed(agent), ["logic:1"]);
  first.dispose();
});

test("a task the browser refused moves to the next tab once there is room for it", async (t) => {
  const { projectId, session: first, refusal } = await refusedTask(t);
  refusal.mock.restore();
  assert.equal(await first.handOver(), true);
  const session = await browser.openTab(projectId);
  const agent = agentOf(session);
  await waiting(agent);
  await agent.continue();
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

for (const refused of [false, true])
  test(`the first request leaves once the browser has ${refused ? "refused" : "stored"} the task`, async (t) => {
    const { session, agent } = await newGame();
    const script = scriptProvider(t, "anthropic", [write(1, LOOK), finish]);
    const sentBefore: number[] = [];
    const set = browser.records.set.bind(browser.records);
    t.mock.method(browser.records, "set", (key: string, value: unknown) => {
      if (key.startsWith("agent-task/")) {
        sentBefore.push(script.requests.length);
        if (refused) throw new DOMException("Full.", "QuotaExceededError");
      }
      return set(key, value);
    });
    await agent.send("Describe the room");
    assert.equal(sentBefore[0], 0);
    assert.equal(script.requests.length, 2);
    assert.deepEqual(changed(agent), ["logic:1"]);
    session.dispose();
  });

test("a tab that was open before a task began leaves the task alone, and a newer page still offers it", async (t) => {
  const { projectId, session: first, agent } = await newGame();
  // This tab read the game before the message was sent, and opens the Agent only later.
  const older = await browser.openTab(projectId);
  scriptProvider(t, "anthropic", [write(1, LOOK), "CUT", finish]);
  await assert.rejects(agent.send("Describe the room"));
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  await first.flush();
  first.dispose();
  const taskId = browser.tasks()[0]!.split("/").at(-1)!;
  await waitUntil(
    async () => !(await navigator.locks.query()).held!.some(({ name }) => name!.endsWith(taskId)),
    "the first tab still holds the task",
  );
  const late = agentOf(older);
  await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: nothing may change
  assert.notEqual(late.task?.status, "paused");
  assert.deepEqual([...late.notice], []);
  assert.equal(browser.tasks().length, 1);
  const again = await visit(projectId);
  await waiting(again.agent);
  await again.agent.continue();
  assert.deepEqual(changed(again.agent), ["logic:1"]);
  again.session.dispose();
  older.dispose();
});

test("without Web Locks a record is kept and not offered", async (t) => {
  const { projectId } = await crashAfterStep(t, []);
  const locked = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  t.after(() => Object.defineProperty(globalThis, "navigator", locked));
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  const { session, agent } = await visit(projectId);
  await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: nothing may appear
  assert.notEqual(agent.task?.status, "paused");
  assert.deepEqual([...agent.notice], []);
  assert.equal(browser.tasks().length, 1);
  session.dispose();
});

test("a game removed while its task waited brings nothing back", async (t) => {
  const { projectId } = await crashAfterStep(t, []);
  await clearCachedGame(projectId);
  assert.deepEqual(browser.tasks(), []);
});

test("a finished task whose record was not removed in time does not return", async (t) => {
  const { projectId, session, agent } = await newGame();
  scriptProvider(t, "anthropic", ["WAIT", write(1, LOOK), finish]);
  let refuse = true;
  const remove = browser.records.delete.bind(browser.records);
  t.mock.method(browser.records, "delete", (key: string) => {
    if (refuse && key.startsWith("agent-task/")) throw new DOMException("No.", "UnknownError");
    return remove(key);
  });
  const work = agent.send("Describe the room");
  await waitUntil(() => browser.tasks().length === 1, "the message stored no task");
  agent.stop();
  await waiting(agent);
  agent.continue();
  await work;
  assert.equal(browser.tasks().length, 1);
  refuse = false;
  session.dispose();
  const again = await visit(projectId);
  await waitUntil(() => browser.tasks().length === 0, "the finished task's record stayed");
  assert.notEqual(again.agent.task?.status, "paused");
  assert.deepEqual(changed(again.agent), ["logic:1"]);
  again.session.dispose();
});

test("a task set aside after a change was applied is not taken for a finished one", async (t) => {
  const { projectId, session, agent } = await newGame();
  agent.autoApprove = true;
  scriptProvider(t, "anthropic", [
    {
      name: "propose_changes",
      input: { label: "Notes", changes: [{ key: "notes", content: "Bright" }] },
    },
    write(1, LOOK),
    "WAIT",
    finish,
  ]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes[0]?.key === "logic:1", "the second step was not stored");
  const chat = agent.current().id;
  agent.stop();
  await waiting(agent);
  await agent.setAside();
  await work;
  agent.newChat();
  assert.equal(agent.task, null);
  await session.flush();
  session.dispose();
  const again = await visit(projectId);
  await waitUntil(() => again.agent.chats().length > 1, "the chats were not saved");
  again.agent.resume(chat);
  await waiting(again.agent);
  assert.ok(!again.agent.current().messages.some((message) => message.spend));
  await again.agent.continue();
  // The setting outlives the page, so the finished change goes in here too.
  assert.equal(again.session.model.capture().read("logic:1")?.content, LOOK);
  assert.equal(again.agent.pending(), null);
  again.session.dispose();
});

test("setting a task aside writes nothing to its chat, and Continue goes on exactly there", async (t) => {
  const { session, agent } = await newGame();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", "Hello.", finish]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  agent.stop();
  await waiting(agent);
  const before = agent.current();
  await agent.setAside();
  await work;
  assert.deepEqual(agent.current(), before);
  assert.equal(agent.task?.reason, "Stopped. Your work is kept.");
  // Another chat works meanwhile.
  agent.newChat();
  await agent.ask("Hi");
  agent.resume(before.id);
  await agent.continue();
  assert.equal(script.conversation(3), script.conversation(1));
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

test("while a task is paused a question gets its own chat, and an earlier review can be applied", async (t) => {
  const { session, agent } = await newGame();
  const script = scriptProvider(t, "anthropic", [
    [write(1, LOOK), finish],
    { name: "write_notes", input: { text: "Dark rooms" } },
    "WAIT",
    "It is bright.",
    finish,
  ]);
  await agent.send("Describe the room");
  const work = agent.send("Write that down").catch(() => {});
  await waitUntil(() => script.requests.length === 3, "the second request never left");
  agent.stop();
  await waiting(agent);
  const chat = agent.current().id;
  assert.equal(await agent.ask("Is it bright?"), "It is bright.");
  await work;
  assert.notEqual(agent.current().id, chat);
  agent.resume(chat);
  await agent.approve();
  assert.match(String(session.model.capture().read("logic:1")?.content), /A bright room/);
  assert.equal(agent.task?.status, "paused");
  await agent.continue();
  assert.match(script.conversation(4), /user-action/);
  assert.deepEqual(changed(agent), ["notes"]);
  session.dispose();
});

test("the card names a part that changed after the task read it, and the result waits for review", async (t) => {
  const { projectId } = await crashAfterStep(t, [finish]);
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  assert.deepEqual([...agent.changedParts], []);
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Typing", [
      { key: "logic:1", content: 'print("Mine");\nreturn;' },
    ]),
    label: "Typing",
    origin: "logic",
    author: "creator",
  });
  assert.deepEqual([...agent.changedParts], ["logic:1"]);
  agent.autoApprove = true;
  await agent.continue();
  assert.deepEqual(changed(agent), ["logic:1"]);
  assert.match(String(session.model.capture().read("logic:1")?.content), /Mine/);
  session.dispose();
});

test("a part that changed meanwhile waits for review even when the Agent withdraws its edit and makes it again", async (t) => {
  const { projectId } = await crashAfterStep(t, [
    write(1, LOOK),
    { name: "withdraw_changes", input: { reason: null } },
    write(1, LOOK),
    finish,
  ]);
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Typing", [
      { key: "logic:1", content: 'print("Mine");\nreturn;' },
    ]),
    label: "Typing",
    origin: "logic",
    author: "creator",
  });
  agent.autoApprove = true;
  await agent.continue();
  assert.match(String(session.model.capture().read("logic:1")?.content), /Mine/);
  assert.deepEqual(changed(agent), ["logic:1"]);
  session.dispose();
});

for (const change of ["an Update", "Undo of its own step"])
  for (const joins of [false, true])
    test(`after ${change} the Agent is told to read again when a stopped task goes on${joins ? " with a message" : ""}`, async (t) => {
      const { projectId, session: opened, agent: first } = await newGame();
      const mine = { key: "logic:1", content: 'print("Mine");\nreturn;' };
      const undoes = change !== "an Update";
      useAutoApply().setEnabled(undoes);
      const steps = undoes
        ? [{ name: "propose_changes", input: { label: "A line", changes: [mine] } }]
        : [];
      const read = { name: "read_document", input: { key: "logic:1" } };
      const script = scriptProvider(t, "anthropic", [...steps, read, "WAIT", "Done."]);
      void first.send("Describe the room").catch(() => {});
      await waitUntil(
        () => script.requests.length === steps.length + 2,
        "the last request never left",
      );
      if (undoes) assert.equal(opened.model.capture().read("logic:1")?.content, mine.content);
      await opened.flush();
      await browser.crash();
      const { session, agent } = await visit(projectId);
      await waiting(agent);
      if (undoes) await session.undo();
      else
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Typing", [mine]),
          label: "Typing",
          origin: "logic",
          author: "creator",
        });
      await (joins ? agent.send("And make it dark") : agent.continue());
      assert.match(
        script.conversation(steps.length + 2),
        /The game may have changed since this task began\. Read a part again before you change it\./,
      );
      session.dispose();
    });

test("the Agent can withdraw an edit it made before the page closed", async (t) => {
  const { projectId, script } = await crashAfterStep(t, [
    { name: "withdraw_changes", input: { reason: null } },
    "Nothing to change.",
  ]);
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await agent.continue();
  assert.match(script.conversation(-1), /Discarded the task's pending changes/);
  assert.equal(agent.pending(), null);
  assert.equal(agent.current().messages.at(-1)?.text, "Nothing to change.");
  session.dispose();
});

test("a follow-up that waited for its turn when the page closed is sent once after Continue", async (t) => {
  const { projectId, agent: first, script } = await crashAfterStepWith(t, "Darker");
  assert.ok(first);
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await agent.continue();
  assert.equal(script.conversation(2).split("Darker").length - 1, 1);
  session.dispose();
});
/** A follow-up reached the model, and the page crashed when only one of the two saves had landed. */
for (const lost of ["task", "chat"] as const)
  test(`a follow-up the model received is asked exactly once after a crash that lost the ${lost}'s last save`, async (t) => {
    const { projectId, agent: first } = await newGame();
    const script = scriptProvider(t, "anthropic", [
      write(1, LOOK),
      "WAIT",
      write(1, LOOK.replace("bright", "dark")),
      "WAIT",
      finish,
      "It is dark.",
    ]);
    void first.send("Describe the room").catch(() => {});
    await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
    first.steer("Make it dark");
    await waitUntil(
      () => JSON.stringify(browser.records.get(projectId)).includes("Make it dark"),
      "the follow-up was not saved",
    );
    first.stop();
    await waiting(first);
    await waitUntil(() => record()?.spend.incomplete === true, "the pause was not stored");
    let refuse = true;
    const set = browser.records.set.bind(browser.records);
    t.mock.method(browser.records, "set", (key: string, value: unknown) => {
      if (refuse && (lost === "task" ? key.startsWith("agent-task/") : key === projectId))
        throw new DOMException("Full.", "QuotaExceededError");
      return set(key, value);
    });
    const { setItem } = localStorage;
    t.mock.method(localStorage, "setItem", (key: string, value: string) => {
      if (refuse && lost === "chat") throw new DOMException("Full.", "QuotaExceededError");
      setItem(key, value);
    });
    void first.continue();
    await waitUntil(() => script.requests.length === 4, "the follow-up was never answered");
    if (lost === "chat")
      await waitUntil(
        () => JSON.stringify(record()).includes("A dark room"),
        "the second step was not stored",
      );
    await new Promise<void>((resolve) => setTimeout(resolve, 20)); // wall-clock: saves settle
    refuse = false;
    await browser.crash();
    const { session, agent } = await visit(projectId);
    await waiting(agent);
    await agent.continue();
    assert.equal(script.conversation(4).split("Make it dark").length - 1, 1);
    session.dispose();
  });
/** One reply that answers a follow-up and changes the room beside it. */
const answerAndWrite = (answer: string, source: string): Step => ({
  reply: {
    id: "answer-and-write",
    type: "message",
    role: "assistant",
    stop_reason: "tool_use",
    content: [
      { type: "text", text: `Follow-up answer: ${answer}` },
      { type: "tool_use", id: "answer-and-write-0", ...write(1, source) },
    ],
    usage: { input_tokens: 0, output_tokens: 1 },
  },
});
test("after a crash the Agent still answers a second follow-up it had only received", async (t) => {
  const { projectId, agent: first } = await newGame();
  const script = scriptProvider(t, "anthropic", [
    write(1, LOOK),
    "WAIT",
    answerAndWrite("The door is north.", LOOK.replace("bright", "dark")),
    "WAIT",
    write(1, LOOK.replace("bright", "red")),
    "WAIT",
    finish,
    "You carry a key.",
  ]);
  void first.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  for (const [question, requests, text] of [
    ["Where is the door?", 4, "A dark room"],
    ["What do I carry?", 6, "A red room"],
  ] as const) {
    first.steer(question);
    first.stop();
    await waiting(first);
    void first.continue().catch(() => {});
    await waitUntil(() => script.requests.length === requests, "the follow-up never left");
    await waitUntil(() => JSON.stringify(record()).includes(text), "the step was not stored");
  }
  assert.equal(record()?.answers.length, 1);
  await browser.crash();
  const { session, agent } = await visit(projectId);
  await waiting(agent);
  await agent.continue();
  assert.equal(script.requests.length, 8, "the Agent was not asked for the second answer");
  assert.match(script.conversation(7), /answer every outstanding creator follow-up/);
  assert.match(agent.current().messages.at(-1)?.text ?? "", /You carry a key\./);
  session.dispose();
});
async function crashAfterStepWith(t: TestContext, followUp: string) {
  const page = await newGame();
  const script = scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish, "Done."]);
  void page.agent.send("Describe the room").catch(() => {});
  await waitUntil(() => script.requests.length === 2, "the second request never left");
  page.agent.steer(followUp);
  await page.session.flush();
  await waitUntil(
    () => JSON.stringify(browser.records.get(page.projectId)).includes(followUp),
    "the follow-up was not saved",
  );
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  await browser.crash();
  return { ...page, script };
}

test("a record from a newer version, or a damaged one, stays untouched and the Agent says so", async (t) => {
  const { projectId } = await crashAfterStep(t, []);
  const key = browser.tasks()[0]!;
  const good = record()!;
  for (const [row, sentence] of [
    [
      { ...good, version: 2 },
      "An unfinished task here was saved by a newer version of this app. Reload the page to update it.",
    ],
    [{ ...good, changes: 7 }, "An unfinished task here could not be read. Send the request again."],
  ] as const) {
    browser.records.set(key, row);
    const { session, agent } = await visit(projectId);
    await waitUntil(() => agent.notice.includes(sentence), sentence);
    assert.notEqual(agent.task?.status, "paused");
    session.dispose();
    assert.deepEqual(browser.records.get(key), row);
  }
});

test("a task left by going to another game waits when the game is opened again in the same page", async (t) => {
  const { projectId, session, agent } = await newGame();
  scriptProvider(t, "anthropic", [write(1, LOOK), "WAIT", finish]);
  const work = agent.send("Describe the room").catch(() => {});
  await waitUntil(() => record()?.changes.length === 1, "the step was not stored");
  await session.flush();
  session.dispose();
  const again = await visit(projectId);
  await waiting(again.agent);
  await work;
  assert.equal(again.agent.notice.includes(ELSEWHERE), false);
  await again.agent.continue();
  assert.deepEqual(changed(again.agent), ["logic:1"]);
  again.session.dispose();
});
