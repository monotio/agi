/** The chat of a game made with AI opens with the person's own brief, never the app's instructions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateAgentChats, personWords } from "../../src/agent/chats.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { waitUntil } from "./async.ts";
import { MODELS, PROVIDERS, scriptProvider, write } from "./agentTaskFixture.ts";

const OUTLINE = "# A quiet garden\n\n## Premise\nYou look after a garden that hums at night.";
const BRIEF = `---\nname: custom\ndescription: A garden\n---\n${OUTLINE}\n`;

for (const provider of PROVIDERS)
  test(`${provider}: a new game's chat opens with the brief and keeps the build prompt for the model`, async (t) => {
    // A reply without tools makes the app ask the model to go on.
    const script = scriptProvider(t, provider, ["I will plan it.", write(1, "return;"), "OFFLINE"]);
    const session = new AgentSession(
      { provider, model: MODELS[provider], apiKey: "test-key" },
      () => {},
      createAgentSessionState(),
    );
    const work = session.startGenesis(BRIEF);
    await waitUntil(() => session.task.snapshot().status === "paused", "the new game never waited");
    const transcript = session.getTranscript();
    session.task.cancel();
    await assert.rejects(work);
    assert.match(script.conversation(1), /Genesis is not finished/);

    const [chat] = migrateAgentChats({ title: "Garden", provider, transcript }).chats;
    assert.deepEqual(
      chat!.messages.filter((message) => message.role === "user").map((message) => message.text),
      [OUTLINE],
    );
    assert.equal(chat!.title, "A quiet garden");
    assert.match(JSON.stringify(chat!.transcript), /GENESIS: Plan the world/);
  });

test("a chat that an earlier version saved shows its brief, and other messages as they are", () => {
  // What releases 1.0 to 1.3 stored as the first message.
  const stored = `### GENESIS: Plan the world, then build its opening room\n\nFirst design it.\n\n---\n${BRIEF.trim()}\n---`;
  assert.equal(personWords(stored), OUTLINE);
  assert.equal(personWords("Add a lamp\n---\nand a sign\n---"), "Add a lamp\n---\nand a sign\n---");
});
