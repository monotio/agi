/** The Agent's changes go in by themselves until the person turns that off, and that choice stays. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { borrowWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { AUTO_APPLY_KEY, useAutoApply } from "../src/settings/autoApply.ts";
import { createSwitchSetting } from "../src/settings/switchSetting.ts";
import { finish, installBrowser, MODELS, scriptProvider, write } from "./agentTaskFixture.ts";

const browser = installBrowser();
const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';

/** Open a new game and ask for one change to LOGIC 1. */
async function ask(t: TestContext) {
  const session = await browser.open(await browser.addGame());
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
  const request = async () => {
    scriptProvider(t, "anthropic", [write(1, LOOK), finish]);
    await agent.send("Describe the room");
    return {
      waits: agent.pending() !== null,
      logic: session.model.capture().read("logic:1")?.content,
    };
  };
  return { session, agent, request };
}
/** The switch as a page that opens now reads it. */
const nextPage = () => createSwitchSetting(undefined, AUTO_APPLY_KEY, true).enabled.value;

test("a first change goes in without a choice; turned off, changes ask in every chat, game and page", async (t) => {
  assert.equal(localStorage.getItem(AUTO_APPLY_KEY), null);
  const first = await ask(t);
  assert.deepEqual(await first.request(), { waits: false, logic: LOOK });

  first.agent.autoApprove = false;
  first.session.dispose();
  const second = await ask(t);
  assert.deepEqual(await second.request(), { waits: true, logic: "return;" });
  second.agent.newChat();
  assert.deepEqual(await second.request(), { waits: true, logic: "return;" });
  second.session.dispose();
  assert.equal(nextPage(), false);

  second.agent.autoApprove = true;
  assert.equal(nextPage(), true);
});

test("a stored value that cannot be read, or storage that is blocked, leaves the switch working and on", () => {
  localStorage.setItem(AUTO_APPLY_KEY, "maybe");
  assert.equal(nextPage(), true);
  const blocked = () => {
    throw new DOMException("Blocked", "SecurityError");
  };
  const setting = createSwitchSetting({ getItem: blocked, setItem: blocked }, AUTO_APPLY_KEY, true);
  assert.equal(setting.enabled.value, true);
  setting.setEnabled(false);
  assert.equal(setting.enabled.value, false);
  assert.equal(useAutoApply().enabled.value, true);
});
