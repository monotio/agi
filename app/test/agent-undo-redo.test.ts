/** An applied change can be undone and brought back from its message, and the message says which. */
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import { borrowWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import {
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
const SKY = "vis 9\nfill 0,0\nend\n";

async function visit(projectId: ProjectId) {
  const session = await browser.open(projectId);
  const agent = borrowWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({
      provider: "anthropic" as const,
      model: MODELS.anthropic,
      apiKey: "test-key",
      budgetUsd: 5,
    }),
  });
  return {
    session,
    agent,
    read: (key: string) => session.model.capture().read(key)?.content,
    edit: (key: string, content: string) =>
      session.submit({
        proposal: session.model.propose(session.model.capture(), "Typing", [{ key, content }]),
        label: "Typing",
        origin: "logic",
        author: "creator",
      }),
    /** What the message says and offers. */
    shows(message: string) {
      return [agent.reviewOutcome(message), agent.canRedo(message)];
    },
  };
}
/** A game with one applied Agent change, which writes LOGIC `room`. */
async function applied(
  t: TestContext,
  room = 1,
  later: readonly Step[] = [],
  parts: Record<string, string> = {},
) {
  browser.records.clear();
  const projectId = await browser.addGame({ parts });
  const page = await visit(projectId);
  const script = scriptProvider(t, "anthropic", [write(room, LOOK), finish, ...later]);
  await page.agent.send("Describe the room");
  await page.agent.approve();
  const message = page.agent.current().messages.find((entry) => entry.commit)!.id;
  return { projectId, ...page, script, message };
}

test("an undone change says Undone, and Redo brings it back", async (t) => {
  const { session, agent, read, shows, message, script } = await applied(t, 1, ["It is there."]);
  assert.deepEqual(shows(message), ["Applied", false]);
  await agent.undoMessage(message);
  assert.equal(read("logic:1"), "return;");
  assert.deepEqual(shows(message), ["Undone", true]);
  await agent.redoMessage(message);
  assert.equal(read("logic:1"), LOOK);
  assert.deepEqual(shows(message), ["Applied", false]);
  await agent.ask("What does the room say?");
  assert.match(script.conversation(2), /"decision\\":\\"undo/);
  assert.match(script.conversation(2), /"decision\\":\\"restore/);
  session.dispose();
});

test("the game's own Undo and Redo change what the message says", async (t) => {
  const { session, shows, message } = await applied(t);
  await session.undo();
  assert.deepEqual(shows(message), ["Undone", true]);
  await session.redo();
  assert.deepEqual(shows(message), ["Applied", false]);
  session.dispose();
});

test("a change is undone and brought back beside later edits to other parts, also after a reload", async (t) => {
  const { projectId, session, agent, read, edit, shows, message } = await applied(t);
  await edit("picture:1", SKY);
  await agent.undoMessage(message);
  assert.deepEqual([read("logic:1"), read("picture:1")], ["return;", SKY]);
  assert.deepEqual(shows(message), ["Undone", true]);
  await session.flush();
  const reopened = await visit(projectId);
  assert.deepEqual(reopened.shows(message), ["Undone", true]);
  await reopened.agent.redoMessage(message);
  assert.deepEqual([reopened.read("logic:1"), reopened.read("picture:1")], [LOOK, SKY]);
  assert.deepEqual(reopened.shows(message), ["Applied", false]);
  reopened.session.dispose();
});

test("a part that changed later keeps the later edit and names it", async (t) => {
  const { session, agent, read, edit, shows, message } = await applied(t);
  await edit("logic:1", "return; // mine");
  await assert.rejects(agent.undoMessage(message), {
    message: "Later edits changed LOGIC 1. Open Project history to go back.",
  });
  assert.equal(read("logic:1"), "return; // mine");
  assert.deepEqual(shows(message), ["Applied", false]);
  session.dispose();
});

test("an undone part that was edited since offers no Redo", async (t) => {
  const { session, agent, read, edit, shows, message } = await applied(t);
  await agent.undoMessage(message);
  await edit("logic:1", "return; // mine");
  assert.deepEqual(shows(message), ["Undone", false]);
  await assert.rejects(agent.redoMessage(message), /Later edits changed LOGIC 1\./);
  assert.equal(read("logic:1"), "return; // mine");
  session.dispose();
});

test("two changes to one part are undone in turn, and only the first can come back first", async (t) => {
  const again = LOOK.replace("bright", "dark");
  const { session, agent, read, shows, message } = await applied(t, 1, [write(1, again), finish]);
  await agent.send("Make it dark");
  await agent.approve();
  const second = agent.current().messages.findLast((entry) => entry.commit)!.id;
  await agent.undoMessage(second);
  await agent.undoMessage(message);
  assert.equal(read("logic:1"), "return;");
  assert.deepEqual(shows(message), ["Undone", true]);
  assert.deepEqual(shows(second), ["Undone", false]);
  await agent.redoMessage(message);
  assert.deepEqual(shows(second), ["Undone", true]);
  session.dispose();
});

test("Undo on a message leaves an unsaved edit of another part alone", async (t) => {
  const { session, agent, read, shows, message } = await applied(t);
  session.drafts().stage([{ key: "picture:1", content: SKY }]);
  await agent.undoMessage(message);
  assert.equal(read("logic:1"), "return;");
  assert.deepEqual(shows(message), ["Undone", true]);
  assert.equal(session.workingSnapshot().read("picture:1")!.content, SKY);
  session.dispose();
});

const JUMP = 'if (said("look")) { new.room.v(v40); }\nreturn;';
for (const [since, change] of [
  ["nothing else", async () => {}],
  ["a later update of another part", ({ edit }) => edit("notes", "A plan.")],
  [
    "an unsaved edit of another part",
    async ({ session }) => session.drafts().stage([{ key: "notes", content: "A plan." }]),
  ],
] as readonly [string, (page: Awaited<ReturnType<typeof applied>>) => Promise<unknown>][])
  test(`Undo takes back a new room that a computed jump may still reach, after ${since}`, async (t) => {
    const page = await applied(t, 5, [], { "logic:1": JUMP });
    const { session, agent, read, shows, message } = page;
    await change(page);
    await agent.undoMessage(message);
    assert.equal(read("logic:5"), undefined);
    assert.deepEqual(shows(message), ["Undone", true]);
    assert.equal((await page.edit("logic:2", LOOK)).status, "committed", "the next update goes in");
    await agent.redoMessage(message);
    assert.equal(read("logic:5"), LOOK);
    assert.deepEqual(shows(message), ["Applied", false]);
    session.dispose();
  });

test("Undo on a message takes a new room's later Launch along", async (t) => {
  const { session, agent, read, edit, message } = await applied(t, 5);
  const launches = { "5": { entries: [{ id: "door", name: "At the door" }] } };
  await edit("world", JSON.stringify({ rooms: {}, facts: {}, quests: {}, launches }));
  await agent.undoMessage(message);
  assert.equal(read("logic:5"), undefined);
  assert.equal(JSON.parse(String(read("world"))).launches, undefined);
  session.dispose();
});
