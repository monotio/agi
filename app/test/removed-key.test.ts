/** Remove key: the work that waits is kept, and no request leaves with the removed key. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
import { pauseActions } from "../src/agent/agentTaskPresentation.ts";
import { useAuthoringController } from "../src/authoring/useAuthoringController.ts";
import { createAiConfigUpdater } from "../src/engine/aiConfigUpdate.ts";
import { AI_SETTINGS_KEY, loadAiSettings } from "../src/settings/aiSettings.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { waitUntil } from "./async.ts";
import {
  declined,
  finish,
  MODELS,
  openGame,
  PROVIDERS,
  scriptProvider,
  write,
  type Provider,
} from "./agentTaskFixture.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";

// The creator turned "Apply changes automatically" off, so a change waits for Apply.
beforeEach(() => useAutoApply().setEnabled(false));

const LOOK = 'if (said("look")) { print("A bright room."); }\nreturn;';
const MISSING = {
  anthropic: "The Anthropic API key is missing. Add it in AI settings, then try again.",
  openai: "The OpenAI API key is missing. Add it in AI settings, then try again.",
  gemini: "The Google Gemini API key is missing. Add it in AI settings, then try again.",
};
const keysSent = (script: ReturnType<typeof scriptProvider>) =>
  script.headers.map((headers) =>
    (headers.get("authorization") ?? headers.get("x-goog-api-key"))!.replace("Bearer ", ""),
  );

function openChat(provider: Provider) {
  const { session } = openGame();
  const config = { provider, model: MODELS[provider], apiKey: "first-key", budgetUsd: 5 };
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ ...config }),
  });
  return { session, agent, config };
}

/** What AI settings calls while `session` has a waiting room. */
function settingsFor(session: AgentSession) {
  const controller = useAuthoringController({
    state: {
      phase: "running",
      powerUp: {
        open: false,
        busy: false,
        opening: false,
        needsConfig: false,
        error: "",
        room: 0,
        context: "",
        messages: [],
      },
      agentTask: null,
      agentLog: [],
      profile: "2.936",
      worldTick: 0,
      planDurableRev: "",
    },
    getWorker: () => null,
    query: async <T>() => ({}) as T,
    logAgent: () => {},
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => null,
    setBootedGame: () => {},
    flushAutosave: async () => {},
    getAutosaveWrite: async () => true,
    clearAutosave: () => {},
    awaitPatched: async () => {},
  } as unknown as Parameters<typeof useAuthoringController>[0]);
  controller.setSession(session);
  return createAiConfigUpdater({
    getController: () => controller,
    getLoading: () => undefined,
    getOwner: () => ({
      game: null,
      worker: null,
      mode: "play",
      modeGeneration: 0,
      project: null,
      sessionId: 1,
    }),
    publish: (_config, commit) => commit?.(),
  });
}

for (const provider of PROVIDERS)
  test(`${provider}: a stopped task whose key is removed waits for a key and keeps its edits`, async (t) => {
    const { session, agent, config } = openChat(provider);
    const script = scriptProvider(t, provider, [write(1, LOOK), "WAIT", finish]);
    const work = agent.send("Describe the room").catch(() => {});
    await waitUntil(() => script.requests.length === 2, "the second request never left");
    agent.stop();
    await waitUntil(() => agent.task?.status === "paused", "Stop never paused");

    config.apiKey = "";
    await assert.rejects(agent.continue());
    await work;
    assert.equal(agent.task?.status, "paused");
    assert.equal(agent.task?.reason, MISSING[provider]);
    assert.deepEqual(pauseActions(agent.task?.pause), {
      resume: "Try again",
      settings: true,
      activity: false,
    });
    assert.equal(script.requests.length, 2, "nothing is sent without a key");

    config.apiKey = "second-key";
    await agent.continue();
    assert.deepEqual(keysSent(script), ["first-key", "first-key", "second-key"]);
    assert.match(String(agent.pending()!.changes()[0]!.content), /A bright room/);
    session.dispose();
  });

test("a stopped question whose key is removed ends, and its answer never uses that key", async (t) => {
  const { session, agent, config } = openChat("anthropic");
  const script = scriptProvider(t, "anthropic", ["WAIT", "The lamp is lit."]);
  const work = agent.ask("Is the lamp lit?").catch(() => {});
  await waitUntil(() => script.requests.length === 1, "the question never left");
  agent.stop();
  await waitUntil(() => agent.task?.status === "paused", "Stop never paused");
  config.apiKey = "";
  await agent.continue();
  await work;
  assert.equal(script.requests.length, 1);
  assert.ok(agent.unanswered, "the question can be asked again");
  config.apiKey = "second-key";
  assert.equal(await agent.askAgain(), "The lamp is lit.");
  assert.deepEqual(keysSent(script), ["first-key", "second-key"]);
  session.dispose();
});

test("a waiting room whose key is removed keeps what it made and goes on with the next key", async (t) => {
  const picture = { name: "write_picture", input: { room: 2, source: "vis 1\nfill 0,0\nend" } };
  const script = scriptProvider(t, "openai", [
    [write(2, "return;"), picture],
    declined("I cannot help with that."),
    finish,
  ]);
  const config = { provider: "openai" as const, model: MODELS.openai, apiKey: "first-key" };
  const session = new AgentSession(config, () => {}, createAgentSessionState());
  const paused = () => session.task.snapshot().status === "paused";
  const work = session.handle({ op: "room", context: { room: 2, from: 1 } });
  await waitUntil(paused, "the room never waited");

  const apply = settingsFor(session);
  let stored = 0;
  const removed = { ...config, apiKey: "" };
  await assert.rejects(
    apply(removed, () => stored++),
    /Connect an API key/,
  );
  assert.equal(stored, 0, "saving without a key is still refused");
  await apply(removed, () => stored++, true);
  assert.equal(stored, 1);
  assert.ok(paused());
  session.task.resume();
  await waitUntil(paused, "the room did not wait for a key");
  assert.equal(session.task.snapshot().reason, MISSING.openai);
  assert.equal(script.requests.length, 2, "nothing is sent without a key");

  await apply({ ...config, apiKey: "second-key" });
  session.task.resume();
  await work;
  assert.deepEqual(keysSent(script), ["first-key", "first-key", "second-key"]);
  assert.match(script.conversation(2), /write_picture/);
});

test("a key that cannot be removed from storage stays with the waiting room", async (t) => {
  const script = scriptProvider(t, "openai", [write(1, "return;"), { status: 401 }, finish]);
  const config = { provider: "openai" as const, model: MODELS.openai, apiKey: "first-key" };
  const session = new AgentSession(config, () => {}, createAgentSessionState());
  const work = session.startGenesis("A quiet garden.");
  await waitUntil(() => session.task.snapshot().status === "paused", "the new game never waited");
  assert.throws(
    () =>
      session.changeSettings(
        { ...config, apiKey: "" },
        () => {
          throw new Error("Storage refused.");
        },
        true,
      ),
    /Storage refused/,
  );
  session.task.resume();
  await work;
  assert.deepEqual(keysSent(script), ["first-key", "first-key", "first-key"]);
});

for (const provider of PROVIDERS)
  test(`${provider}: a task goes on with the key that another tab left in the browser`, async (t) => {
    const { session, agent } = openChat(provider);
    const stored = new Map<string, string>();
    const localStorage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
    t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
    // This tab still holds "first-key"; only what the browser has saved changes.
    const saveElsewhere = (apiKey: string) => {
      const settings = loadAiSettings(localStorage, DEFAULT_MODELS, false);
      settings.profiles[provider].apiKey = apiKey;
      localStorage.setItem(AI_SETTINGS_KEY, JSON.stringify(settings));
    };
    saveElsewhere("first-key");
    const script = scriptProvider(t, provider, ["WAIT", write(1, LOOK), finish]);
    const work = agent.send("Describe the room").catch(() => {});
    await waitUntil(() => script.requests.length === 1, "the first request never left");
    agent.stop();
    await waitUntil(() => agent.task?.status === "paused", "Stop never paused");

    saveElsewhere("");
    await agent.continue().catch(() => {});
    await waitUntil(
      () => agent.task?.reason === MISSING[provider],
      "the task did not ask for a key",
    );
    assert.equal(agent.task?.status, "paused");
    assert.equal(script.requests.length, 1, "nothing is sent with the removed key");

    saveElsewhere("second-key");
    await agent.continue();
    await work;
    assert.deepEqual(keysSent(script), ["first-key", "second-key", "second-key"]);
    assert.match(String(agent.pending()!.changes()[0]!.content), /A bright room/);
    session.dispose();
  });
