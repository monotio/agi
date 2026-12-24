/** The browser's copy of an unfinished Agent task: what is written, when it is refused, and what reads it. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import {
  agentTaskKey,
  loadAgentTasks,
  readAgentTask,
  removeAgentTask,
  writeAgentTask,
  type AgentTaskContent,
  type AgentTaskRecord,
} from "../src/project/agentTaskRecords.ts";

const records = installIndexedDbFixture();
beforeEach(() => records.clear());

const GAME = { projectId: "garden", lifetime: "life-1" };
const receipt = (projectId: string, epoch: string, deleted = false) =>
  records.set(`lifetime/${projectId}`, { projectId: `lifetime/${projectId}`, epoch, deleted });
const content = (part: Partial<AgentTaskContent> = {}): AgentTaskContent => ({
  chatId: "chat-1",
  provider: "anthropic",
  model: "claude-opus-5-5",
  decisions: 0,
  transcript: [{ role: "user", content: "Describe the room" }],
  received: [],
  answers: [],
  awaitingAnswer: false,
  label: "Room text",
  changes: [
    { key: "logic:1", before: "return;", content: 'print("Hello");\nreturn;' },
    { key: "view:2", before: null, content: new Uint8Array([1, 2]) },
  ],
  review: false,
  spend: { amount: 0.6, budget: 5, allowance: 5, priceKnown: true, incomplete: false },
  ...part,
});
const stored = (key: string) => records.get(key) as AgentTaskRecord;

test("a saved task comes back with its staged parts, conversation and spend", async () => {
  receipt("garden", "life-1");
  const key = await writeAgentTask(GAME, "task-1", content());
  assert.equal(key, "agent-task/garden/task-1");
  const [found] = await loadAgentTasks(GAME);
  assert.ok(found && "record" in found);
  assert.equal(found.taskId, "task-1");
  const { projectId, format, version, savedAt, lifetime, ...rest } = found.record;
  assert.deepEqual(rest, content());
  assert.deepEqual(
    [projectId, format, version, lifetime],
    [key, "monotio.agi.agent-task", 1, "life-1"],
  );
  assert.ok(savedAt > 0);
  await removeAgentTask(key);
  assert.deepEqual(await loadAgentTasks(GAME), []);
});

test("a removed game takes no more task writes, and its old tasks never reach a game added again", async () => {
  receipt("garden", "life-1");
  await writeAgentTask(GAME, "task-1", content());
  receipt("garden", "life-1", true);
  await assert.rejects(writeAgentTask(GAME, "task-1", content()), { name: "ProjectDeletedError" });
  receipt("garden", "life-2");
  await assert.rejects(writeAgentTask(GAME, "task-1", content()), { name: "ProjectDeletedError" });
  assert.deepEqual(await loadAgentTasks({ projectId: "garden", lifetime: "life-2" }), []);
  assert.equal(records.has(agentTaskKey("garden", "task-1")), false);
});

test("a task moves with its game to the remix in one step", async () => {
  receipt("garden", "life-1");
  receipt("remix", "life-9");
  const previous = await writeAgentTask(GAME, "task-1", content());
  const remix = { projectId: "remix", lifetime: "life-9" };
  await writeAgentTask(remix, "task-1", content(), { previous });
  assert.deepEqual(
    [...records.keys()].filter((key) => String(key).startsWith("agent-task/")),
    ["agent-task/remix/task-1"],
  );
  // A move that cannot be stored leaves the task where it was.
  receipt("lost", "life-3", true);
  await assert.rejects(
    writeAgentTask({ projectId: "lost", lifetime: "life-3" }, "task-1", content(), {
      previous: "agent-task/remix/task-1",
    }),
  );
  assert.ok(records.has("agent-task/remix/task-1"));
});

test("only a game's newest task keeps its conversation; older ones keep their work", async () => {
  receipt("garden", "life-1");
  receipt("other", "life-1");
  await writeAgentTask({ projectId: "other", lifetime: "life-1" }, "task-0", content());
  await writeAgentTask(GAME, "task-1", content());
  await writeAgentTask(GAME, "task-2", content(), { newest: true });
  assert.equal(stored("agent-task/garden/task-1").transcript, null);
  assert.deepEqual(stored("agent-task/garden/task-1").changes, content().changes);
  assert.ok(stored("agent-task/garden/task-2").transcript);
  assert.ok(stored("agent-task/other/task-0").transcript);
});

test("a full store keeps the work and drops the conversation; when even that fails, the last good record stays", async (t) => {
  receipt("garden", "life-1");
  const key = await writeAgentTask(GAME, "task-1", content());
  let room = 1;
  const set = records.set.bind(records);
  t.mock.method(records, "set", (at: string, value: AgentTaskRecord) => {
    if (at === key && (value.transcript !== null || room <= 0))
      throw new DOMException("Full.", "QuotaExceededError");
    return set(at, value);
  });
  await writeAgentTask(GAME, "task-1", content({ label: "Second" }));
  assert.equal(stored(key).transcript, null);
  assert.equal(stored(key).label, "Second");
  room = 0;
  await assert.rejects(writeAgentTask(GAME, "task-1", content({ label: "Third" })), {
    name: "QuotaExceededError",
  });
  assert.equal(stored(key).label, "Second");
});

test("a conversation over 32 MB is left out", async () => {
  receipt("garden", "life-1");
  const long = [{ role: "user", content: "x".repeat(32 * 1024 * 1024) }];
  const key = await writeAgentTask(GAME, "task-1", content({ transcript: long }));
  assert.equal(stored(key).transcript, null);
  assert.equal(stored(key).changes.length, 2);
});

test("a newer or damaged record is reported and left untouched; only the conversation may be missing", async () => {
  receipt("garden", "life-1");
  const good = stored(await writeAgentTask(GAME, "good", content()));
  const cases: Record<string, unknown> = {
    newer: { ...good, version: 2, spend: "another shape" },
    badSpend: { ...good, spend: { ...good.spend, amount: -1 } },
    badKey: { ...good, changes: [{ key: "../x", before: null, content: "" }] },
    badContent: { ...good, changes: [{ key: "logic:1", before: null, content: 7 }] },
    noChanges: { ...good, changes: undefined },
  };
  for (const [name, row] of Object.entries(cases)) {
    const key = agentTaskKey("garden", name);
    records.set(key, { ...(row as object), projectId: key });
  }
  const before = new Map(records);
  const found = await loadAgentTasks(GAME);
  assert.deepEqual(
    Object.fromEntries(
      found.map((task) => [task.taskId, "problem" in task ? task.problem : "read"]),
    ),
    {
      good: "read",
      newer: "newer",
      badSpend: "damaged",
      badKey: "damaged",
      badContent: "damaged",
      noChanges: "damaged",
    },
  );
  assert.deepEqual(records, before);
  const lost = readAgentTask({ ...good, transcript: "text", later: true });
  assert.ok(typeof lost !== "string" && lost.transcript === null);
});
