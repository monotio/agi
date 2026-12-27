/** The Agent's step goes in beside the creator's own changes, and nobody's work is lost. */
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
installIndexedDbFixture();
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";
import { readProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import type { ProjectChange, ProjectContent } from "../../src/authoring/projectContent.ts";
import { approveCapturedReview, captureReviewOwner } from "../src/agent/agentRequestOwner.ts";
import {
  AgentTestReviewChanged,
  createWorkspaceAgent,
  PickFirst,
  type WorkspaceAgentRuntime,
} from "../src/agent/workspaceAgent.ts";
import { useAuthoringController } from "../src/authoring/useAuthoringController.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";
import { DOT_EGO } from "../../test/studioAgentFixtures.ts";
import { waitUntil } from "./async.ts";
import {
  MODELS,
  finish,
  newGame,
  openGame,
  scriptProvider,
  write,
  type Step,
} from "./agentTaskFixture.ts";

beforeEach(() => useAutoApply().setEnabled(false));

const LOGIC = `if (new_room) {
  load.pic(v0);
  draw.pic(v0);
  show.pic();
}
print("One");
print("Two");
print("Three");
print("Four");
return;
`;
const AGENT = LOGIC.replace("One", "Agent one");
/** The creator changed another line, or the Agent's. */
const OTHER = LOGIC.replace("Four", "My four");
const SAME = LOGIC.replace("One", "My one");
const LAMP = "set(lamp);\nreturn;\n";

const flags = (names: Record<string, number>) => ({
  key: "bindings",
  content: JSON.stringify(
    Object.fromEntries(Object.entries(names).map(([name, num]) => [name, { kind: "flag", num }])),
  ),
});
const world = (description: string, more: object = {}) =>
  JSON.stringify({
    rooms: { 1: { title: "Start", description, exits: {} } },
    facts: {},
    quests: {},
    ...more,
  });
const tests = (...list: readonly object[]) =>
  JSON.stringify({ format: "monotio.agi.tests.v2", tests: list });
const propose = (...changes: ProjectChange[]) => ({
  name: "propose_changes",
  input: { label: "Agent", changes },
});

function open(
  t: TestContext,
  steps: (creator: (...changes: ProjectChange[]) => () => Promise<unknown>) => Step[],
  {
    auto = true,
    parts = {},
    beforeApprove,
    runtimeOf,
  }: {
    auto?: boolean;
    parts?: Record<string, ProjectContent>;
    beforeApprove?: () => Promise<void>;
    runtimeOf?: (session: ProjectSession) => WorkspaceAgentRuntime;
  } = {},
) {
  const { session, saved } = openGame(
    newGame({ "logic:1": LOGIC, "logic:9": "return;\n", world: world("Start"), ...parts }),
  );
  t.after(() => session.dispose());
  /** Update in an editor. */
  const update = (...changes: ProjectChange[]) =>
    session.submit({
      proposal: session.model.propose(session.model.capture(), "Mine", changes),
      label: "Mine",
      origin: "logic",
      author: "creator",
    });
  const script = scriptProvider(
    t,
    "anthropic",
    steps(
      (...changes) =>
        () =>
          update(...changes),
    ),
  );
  // The panel gives a task one runtime, which it keeps over Continue.
  const runtime = runtimeOf?.(session);
  const options = {
    session,
    ...(runtime ? { runtime: () => runtime } : {}),
    profileId: "2.936" as const,
    config: () => ({
      provider: "anthropic" as const,
      model: MODELS.anthropic,
      apiKey: "placeholder",
      budgetUsd: 5,
    }),
    ...(beforeApprove ? { beforeApprove } : {}),
  };
  const agent = createWorkspaceAgent(options);
  agent.autoApprove = auto;
  /** Close the game and open it again from what was saved. */
  const reopen = async () => {
    await session.flush();
    const again = openGame(saved()).session;
    t.after(() => again.dispose());
    return { session: again, agent: createWorkspaceAgent({ ...options, session: again }) };
  };
  return { session, script, options, agent, update, reopen };
}
type Agent = ReturnType<typeof createWorkspaceAgent>;
const read = (session: ProjectSession, key: string) => session.model.capture().read(key)?.content;
const lines = (session: ProjectSession, key = "logic:1") => String(read(session, key));
const documents = (session: ProjectSession) => session.model.capture().documents();
/** The two sides of the review: the game now, and the game after Apply. */
function shown(agent: Agent) {
  const { base, candidate } = agent.reviewFor(agent.pending()!.messageId)!;
  return { before: readProjectWorkspace(base), after: readProjectWorkspace(candidate) };
}
/** Apply as the panel does: every part but those where the creator keeps their own version. */
const applyBut = (agent: Agent, ...own: string[]) =>
  agent.approve(
    agent
      .pending()!
      .changes()
      .map(({ key }) => key)
      .filter((key) => !own.includes(key)),
  );

for (const auto of [true, false])
  for (const [where, own] of [
    ["another LOGIC", { key: "logic:9", content: "set(f40);\nreturn;\n" }],
    ["another line of the same LOGIC", { key: "logic:1", content: OTHER }],
  ] as const)
    test(`the creator keeps a change to ${where}, and Undo takes back the Agent's step alone${auto ? "" : ", as the review showed it"}`, async (t) => {
      const { session, agent } = open(t, (creator) => [write(1, AGENT), creator(own), "Done."], {
        auto,
      });
      await agent.send("Greet the player");
      if (!auto) {
        assert.deepEqual(agent.pending()!.both, []);
        const { before, after } = shown(agent);
        assert.equal(before[own.key], own.content);
        await agent.approve();
        assert.deepEqual(documents(session), after);
      }
      assert.equal(agent.pending(), null, agent.error);
      assert.match(lines(session), own.key === "logic:1" ? /Agent one[^]*My four/ : /Agent one/);
      const message = agent.current().messages.find((entry) => entry.commit)!.id;
      await agent.undoMessage(message);
      assert.equal(read(session, own.key), own.content);
      assert.doesNotMatch(lines(session), /Agent one/);
      await agent.redoMessage(message);
      assert.match(lines(session), /Agent one/);
    });

for (const auto of [true, false])
  for (const own of [true, false])
    test(`the same line in both versions waits, and the creator gets ${own ? "their own" : "the Agent's"} version, automatic Apply ${auto ? "on" : "off"}`, async (t) => {
      const { session, agent } = open(
        t,
        (creator) => [
          write(1, AGENT),
          creator({ key: "logic:1", content: SAME }),
          propose({ key: "notes", content: "A lesson" }),
          "Done.",
        ],
        { auto },
      );
      await agent.send("Greet the player");
      assert.deepEqual(agent.pending()?.both, ["logic:1"], agent.error);
      assert.equal(agent.error, "", "a question is no error");
      assert.equal(lines(session), SAME, "nothing goes in before the creator picks");
      assert.equal(read(session, "notes"), undefined);
      const { before, after } = shown(agent);
      assert.deepEqual([before["logic:1"], after["logic:1"]], [SAME, AGENT]);
      await assert.rejects(agent.approve(), /^Error: You and the Agent both changed a part\./);
      await applyBut(agent, ...(own ? ["logic:1"] : []));
      assert.equal(agent.pending(), null, agent.error);
      assert.equal(lines(session), own ? SAME : AGENT);
      assert.equal(read(session, "notes"), "A lesson");
      await session.undo();
      assert.deepEqual([lines(session), read(session, "notes")], [SAME, undefined]);
    });

test("two steps of one task wait together when the first holds a question", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator({ key: "logic:1", content: SAME }),
    propose({ key: "logic:1", content: AGENT }),
    propose({ key: "notes", content: "A lesson" }),
    "Done.",
  ]);
  await agent.send("Greet the player, and write that down");
  assert.deepEqual(agent.pending()?.both, ["logic:1"]);
  assert.equal(read(session, "notes"), undefined);
  await applyBut(agent, "logic:1");
  assert.equal(lines(session), SAME);
  assert.equal(lines(session, "notes"), "A lesson");
});

test("a question ends when the same task takes its step back", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator({ key: "logic:1", content: SAME }),
    propose({ key: "logic:1", content: AGENT }),
    propose({ key: "logic:1", content: LOGIC }),
    "On second thought, nothing changes.",
  ]);
  await agent.send("Greet the player");
  assert.equal(agent.pending(), null, agent.error);
  assert.equal(lines(session), SAME);
});

test("what waited beside a question still waits when the Agent takes that part back", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator({ key: "logic:1", content: SAME }),
    propose({ key: "logic:1", content: AGENT }, { key: "logic:9", content: null }),
    propose({ key: "logic:1", content: LOGIC }),
    "LOGIC 9 is not used.",
  ]);
  await agent.send("Greet the player");
  assert.deepEqual(
    agent
      .pending()
      ?.changes()
      .map(({ key }) => key),
    ["logic:9"],
    agent.error,
  );
  assert.ok(session.model.capture().read("logic:9"), "LOGIC 9 goes with Apply");
  await agent.approve();
  assert.equal(session.model.capture().read("logic:9"), undefined);
});

test("what is left of a step waits when the creator's change to its line lands during automatic Apply", async (t) => {
  const { session, agent, update } = open(t, () => [
    propose({ key: "logic:1", content: AGENT }, { key: "logic:9", content: null }),
    propose({ key: "logic:1", content: LOGIC }),
    "LOGIC 9 is not used.",
  ]);
  const submit = session.submit;
  let landed = false;
  t.mock.method(session, "submit", async (input: Parameters<typeof submit>[0]) => {
    if (input.author === "agent" && !landed) {
      landed = true;
      await update({ key: "logic:1", content: SAME });
    }
    return submit(input);
  });
  await agent.send("Greet the player");
  assert.equal(lines(session), SAME);
  assert.ok(read(session, "logic:9"), "LOGIC 9 goes with Apply");
  assert.deepEqual(
    agent
      .pending()
      ?.changes()
      .map(({ key }) => key),
    ["logic:9"],
  );
});

test("a step that met the creator's changes tells the Agent which parts to read again, and which number moved", async (t) => {
  const { session, agent, script } = open(t, (creator) => [
    creator({ key: "logic:9", content: LAMP }, flags({ lamp: 60 })),
    propose(flags({ door: 60 }), { key: "logic:1", content: `set(door);\n${LOGIC}` }),
    propose({ key: "notes", content: "A lesson" }),
    "Done.",
  ]);
  await agent.send("Add a door");
  assert.match(
    script.conversation(1),
    /IMPORTANT: the creator changed the game while you worked\. These parts now hold the creator's changes too: bindings, logic:9\. Keep them\. Your copies are out of date, so read each of these parts again before you change it\. door is flag 32 now\. Changes applied/,
  );
  const names = JSON.parse(lines(session, "bindings")) as Record<string, { num: number }>;
  assert.deepEqual([names["lamp"]!.num, names["door"]!.num], [60, 32]);
  // The next step met nothing new, so its result says nothing more.
  assert.equal(script.conversation(2).split("the creator changed the game").length, 3);
});

test("the Agent hears of no creator changes when only the app tidied up after its step", async (t) => {
  const launches = { 9: { entries: [{ id: "gate", name: "Gate" }] } };
  const { session, agent, script } = open(
    t,
    () => [propose({ key: "logic:9", content: null }), "Done."],
    { parts: { world: world("Start", { launches }) } },
  );
  await agent.send("Remove LOGIC 9");
  assert.doesNotMatch(lines(session, "world"), /Gate/, "its Launch went along");
  assert.doesNotMatch(script.conversation(1), /the creator changed the game/);
});

test("after a pause and Continue the Agent still knows which parts to read again", async (t) => {
  const { agent, script } = open(t, (creator) => [
    write(1, AGENT),
    creator({ key: "logic:1", content: OTHER }),
    propose({ key: "notes", content: "A lesson" }),
    "CUT",
    "Done.",
  ]);
  await assert.rejects(agent.send("Greet the player"), /was cut off/);
  await agent.continue();
  assert.match(script.conversation(-1), /creator's changes too: logic:1\. Keep them\./);
});

test("the Agent's next task knows about a step that met the creator's changes at its end", async (t) => {
  const { agent, script } = open(t, (creator) => [
    write(1, AGENT),
    creator({ key: "logic:1", content: OTHER }),
    "Done.",
    "Hello.",
  ]);
  await agent.send("Greet the player");
  await agent.send("Hello");
  assert.match(script.conversation(-1), /creator's changes too: logic:1\. Keep them\./);
});

test("a flag that both took: the creator's keeps its number, and the review shows the Agent's new one", async (t) => {
  const { session, agent } = open(
    t,
    (creator) => [
      propose(flags({ door: 60 }), { key: "logic:1", content: `set(door);\n${LOGIC}` }),
      creator({ key: "logic:9", content: LAMP }, flags({ lamp: 60 })),
      "Done.",
    ],
    { auto: false },
  );
  await agent.send("Add a door");
  const { after } = shown(agent);
  await agent.approve();
  assert.equal(read(session, "bindings"), after["bindings"]);
  const names = JSON.parse(lines(session, "bindings")) as Record<string, { num: number }>;
  assert.equal(names["lamp"]!.num, 60);
  assert.notEqual(names["door"]!.num, 60);
});

test("a flag that both wrote by its number waits with the reason, until one of them has another", async (t) => {
  const { session, agent, script, update } = open(t, (creator) => [
    creator({ key: "logic:9", content: "set(f60);\nreturn;\n" }),
    propose({ key: "logic:1", content: `set(f60);\n${LOGIC}` }),
    "Done.",
  ]);
  await agent.send("Add a door");
  const reason =
    "You and the Agent both use flag 60. Change yours, or ask the Agent to use another.";
  assert.equal(agent.pending()!.problem, reason);
  assert.ok(script.conversation(1).includes(reason), "the Agent can choose another by itself");
  await assert.rejects(agent.approve(), new RegExp(reason));
  await update({ key: "logic:9", content: "set(f61);\nreturn;\n" });
  assert.equal(agent.pending()!.problem, undefined);
  await agent.approve();
  assert.match(lines(session), /set\(f60\)/);
});

test("the Agent takes another flag when the creator has its number, and the step goes in", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator({ key: "logic:9", content: "set(f60);\nreturn;\n" }),
    propose({ key: "logic:1", content: `set(f60);\n${LOGIC}` }),
    propose({ key: "logic:1", content: `set(f61);\n${LOGIC}` }),
    "Done.",
  ]);
  await agent.send("Add a door");
  assert.equal(agent.pending(), null, agent.error);
  assert.match(lines(session), /^set\(f61\)/);
});

test("a step that waits for the creator's own mistake names the part and the mistake", async (t) => {
  const { session, agent, script } = open(t, (creator) => [
    creator({ key: "logic:9", content: "prnt(m1);\nreturn;\n" }),
    propose({ key: "logic:1", content: AGENT }),
    "Done.",
  ]);
  await agent.send("Greet the player");
  assert.match(agent.pending()!.problem!, /named below, then try again\. LOGIC 9: .*prnt/);
  assert.match(script.conversation(1), /LOGIC 9: .*prnt/, "the Agent hears it too");
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Mended", [
      { key: "logic:9", content: "return;\n" },
    ]),
    label: "Mended",
    origin: "logic",
    author: "creator",
  });
  assert.equal(agent.pending()!.problem, undefined);
});

test("a step that calls a LOGIC which the creator deleted waits with the reason", async (t) => {
  const { session, agent } = open(t, (creator) => [
    write(1, `call(9);\n${LOGIC}`),
    creator({ key: "logic:9", content: null }),
    "Done.",
  ]);
  await agent.send("Use LOGIC 9");
  assert.match(agent.pending()!.problem!, /^The change refers to a part this game does not have\./);
  assert.equal(lines(session), LOGIC);
});

test("the creator can keep their line over one that no longer works in the game", async (t) => {
  const { session, agent } = open(t, (creator) => [
    write(1, LOGIC.replace('print("One")', "call(9)")),
    creator({ key: "logic:9", content: null }, { key: "logic:1", content: SAME }),
    propose({ key: "notes", content: "A lesson" }),
    "Done.",
  ]);
  await agent.send("Use LOGIC 9");
  assert.deepEqual(agent.pending()?.both, ["logic:1"], agent.error);
  assert.equal(agent.pending()!.problem, undefined);
  await applyBut(agent, "logic:1");
  assert.deepEqual([lines(session), read(session, "notes")], [SAME, "A lesson"]);
});

test("a Launch that the creator saved meanwhile stays, and two on one list are a choice", async (t) => {
  const own = { 9: { entries: [{ id: "mine", name: "Mine" }] } };
  const seen = (room: number) => ({
    name: "configure_launch",
    input: { room, action: "create", id: null, name: "Seen", flags: [{ id: 60, value: true }] },
  });
  const launches = (session: ProjectSession) =>
    (JSON.parse(lines(session, "world")) as { launches: object }).launches;
  const save = { key: "world", content: world("Start", { launches: own }) };
  const other = open(t, (creator) => [seen(1), creator(save), "Done."]);
  await other.agent.send("Add a Launch");
  assert.equal(other.agent.pending(), null, other.agent.error);
  assert.deepEqual(Object.keys(launches(other.session)), ["1", "9"]);
  t.mock.restoreAll();
  const same = open(t, (creator) => [seen(9), creator(save), "Done."]);
  await same.agent.send("Add a Launch");
  assert.deepEqual(same.agent.pending()?.both, ["world"], same.agent.error);
  assert.deepEqual(launches(same.session), own);
});

for (const own of [true, false])
  test(`a room that both described is a choice, and ${own ? "with their own" : "with the Agent's"} version the creator's other rooms stay`, async (t) => {
    const room = { num: 1, title: "Start", description: "Agent", exits: [] };
    const { session, agent } = open(t, (creator) => [
      { name: "update_plan", input: { rooms: [room], facts: [], quests: [] } },
      creator({
        key: "world",
        content: JSON.stringify({
          rooms: {
            1: { title: "Start", description: "Mine", exits: {} },
            7: { title: "Seven", description: "Own", exits: {} },
          },
          facts: {},
          quests: {},
        }),
      }),
      propose({ key: "notes", content: "A lesson" }),
      "Done.",
    ]);
    await agent.send("Describe the rooms");
    assert.deepEqual(agent.pending()?.both, ["world"], agent.error);
    await applyBut(agent, ...(own ? ["world"] : []));
    const { rooms } = JSON.parse(lines(session, "world")) as {
      rooms: Record<string, { description: string }>;
    };
    assert.equal(rooms["1"]!.description, own ? "Mine" : "Agent");
    assert.equal(rooms["7"]!.description, "Own");
  });

test("lines that only make sense in the Agent's own version are a choice: the creator renamed their flag", async (t) => {
  const start = `set(door);\n${LOGIC}`;
  const renamed = start.replace("door", "gate");
  const { session, agent } = open(
    t,
    (creator) => [
      write(1, start.replace("return;", "reset(door);\nreturn;")),
      creator({ key: "logic:1", content: renamed }, flags({ gate: 60 })),
      "Done.",
    ],
    { parts: { "logic:1": start, bindings: flags({ door: 60 }).content } },
  );
  await agent.send("Close the door");
  assert.deepEqual(agent.pending()?.both, ["logic:1"], agent.error);
  assert.equal(lines(session), renamed);
});

test("a name that the Agent adds comes along with its lines, beside the creator's names and lines", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator({ key: "logic:1", content: `${LOGIC}set(lamp);\n` }, flags({ lamp: 60 })),
    propose(flags({ door: 61 }), { key: "logic:1", content: `set(door);\n${LOGIC}` }),
    "Done.",
  ]);
  await agent.send("Add a door");
  assert.equal(agent.pending(), null, agent.error);
  assert.match(lines(session), /set\(door\)[^]*set\(lamp\)/);
  assert.deepEqual(
    JSON.parse(lines(session, "bindings")),
    JSON.parse(flags({ door: 61, lamp: 60 }).content),
  );
});

test("one name with two numbers is a choice, and the creator's number stays when they pick it", async (t) => {
  const { session, agent } = open(t, (creator) => [
    creator(flags({ door: 62 })),
    propose(flags({ door: 61 }), { key: "logic:1", content: `set(door);\n${LOGIC}` }),
    "Done.",
  ]);
  await agent.send("Add a door");
  assert.deepEqual(agent.pending()?.both, ["bindings"], agent.error);
  await applyBut(agent, "bindings");
  assert.equal(read(session, "bindings"), flags({ door: 62 }).content);
  assert.match(lines(session), /set\(door\)/);
});

test("the review follows what the creator changes while it waits, and an Undo too", async (t) => {
  const { session, agent, update } = open(t, () => [write(1, AGENT), "Done."], { auto: false });
  await agent.send("Greet the player");
  const first = agent.pending();
  assert.equal(agent.pending(), first, "the same review while nothing changes");
  await update({ key: "logic:1", content: OTHER });
  assert.notEqual(agent.pending(), first, "a click on the older comparison no longer counts");
  assert.deepEqual(agent.pending()!.both, []);
  await update({ key: "logic:1", content: SAME });
  assert.deepEqual(agent.pending()!.both, ["logic:1"]);
  await session.undo();
  assert.deepEqual(agent.pending()!.both, []);
  await agent.approve();
  assert.match(lines(session), /Agent one[^]*My four/);
});

for (const auto of [true, false])
  test(`an Update that lands during ${auto ? "an automatic Apply" : "Apply"} stays, and the review shows it`, async (t) => {
    let landed: Promise<unknown> | undefined;
    const game = open(t, () => [write(1, AGENT), "Done."], {
      auto,
      beforeApprove: async () => {
        landed ??= game.update({ key: "logic:1", content: SAME });
      },
    });
    const { session, agent } = game;
    await agent.send("Greet the player");
    const moved = /The game changed\. Check these changes again, then choose Apply\./;
    if (auto) assert.match(agent.error, moved);
    else await assert.rejects(agent.approve(), moved);
    await landed;
    assert.equal(lines(session), SAME);
    assert.deepEqual(agent.pending()?.both, ["logic:1"]);
  });

for (const typing of [false, true])
  test(`a pick counts only for the versions it was made between: an Update while Apply sets the task aside${typing ? ", and typing there" : ""}`, async (t) => {
    const { session, agent, script, update } = open(t, (creator) => [
      write(1, AGENT),
      creator({ key: "logic:1", content: SAME }),
      "Done.",
      "WAIT",
    ]);
    await agent.send("Greet the player");
    void agent.send("Go on").catch(() => {});
    await waitUntil(() => script.requests.length === 3, "the follow-up was not sent");
    agent.stop();
    await waitUntil(() => agent.task?.status === "paused", "Stop never paused the task");
    if (typing) session.draftClashes = () => ["logic:1"];
    const second = LOGIC.replace("One", "My second one");
    const { saveChats } = session;
    session.saveChats = async (...chats) => {
      session.saveChats = saveChats;
      await update({ key: "logic:1", content: second });
      return saveChats(...chats);
    };
    const owner = () => captureReviewOwner(agent, session, undefined, true);
    await assert.rejects(
      approveCapturedReview(owner(), owner, async () => {}, undefined, false, ["logic:1"]),
      /The game changed\. Check these changes again, then choose Apply\./,
    );
    assert.equal(lines(session), second);
    assert.deepEqual(agent.pending()?.both, ["logic:1"]);
    assert.equal(agent.clash(), undefined, "no question about the comparison that went");
    assert.equal(shown(agent).before["logic:1"], second, "the new comparison shows");
  });

test("Apply first shows a test that the creator saved under the same name", async (t) => {
  const named = (room: number) => tests({ name: "Future", room, steps: [] });
  const { session, agent, update } = open(
    t,
    () => [
      propose({ key: "tests", content: named(5) }),
      { name: "finish", input: { testReasons: [{ test: "Future", reason: "Room 5 is next." }] } },
    ],
    { auto: false },
  );
  await agent.send("Add a test");
  await update({ key: "tests", content: named(9) }, { key: "notes", content: "Mine" });
  await assert.rejects(agent.approve(), AgentTestReviewChanged);
  assert.match(lines(session, "tests"), /"room":\s*9/);
  const { touched } = agent.pending()!.tests()!;
  await agent.approve(undefined, { shownTests: touched });
  assert.match(lines(session, "tests"), /"room":\s*5/);
});

for (const when of ["while the Agent works", "while the review waits"])
  test(`a step that the creator made too ${when} ends by itself`, async (t) => {
    const early = when === "while the Agent works";
    const own = { key: "logic:1", content: AGENT };
    const { session, options, agent, update } = open(
      t,
      (creator) => [write(1, AGENT), ...(early ? [creator(own)] : []), "Done."],
      { auto: early },
    );
    await agent.send("Greet the player");
    if (!early) await update(own);
    const said = agent.current().messages.at(-1)!;
    assert.equal(said.text, "Done.\n\nThe agent finished without changing anything.");
    assert.equal(said.result, undefined, "no changes to open");
    assert.equal(agent.pending(), null, agent.error);
    assert.equal(createWorkspaceAgent(options).pending(), null, "nor after a reload");
    assert.equal(session.history.capture().commits.filter((it) => it.author === "agent").length, 0);
  });

for (const when of ["while the Agent works", "while the review waits"])
  test(`a new flag that both set in the same way ${when} is no clash, and the step ends`, async (t) => {
    const early = when === "while the Agent works";
    const own = { key: "logic:9", content: "set(f60);\nreturn;\n" };
    const { agent, update } = open(
      t,
      (creator) => [write(9, own.content), ...(early ? [creator(own)] : []), "Done."],
      { auto: early },
    );
    await agent.send("Set a flag");
    if (!early) await update(own);
    assert.equal(agent.pending(), null, agent.pending()?.problem);
  });

test("a review that ended by itself stays away after an Undo and a reload", async (t) => {
  const { session, agent, update, reopen } = open(t, () => [write(1, AGENT), "Done."], {
    auto: false,
  });
  await agent.send("Greet the player");
  await session.flush();
  await update({ key: "logic:1", content: AGENT });
  assert.equal(agent.pending(), null);
  await session.undo();
  const again = await reopen();
  assert.equal(lines(again.session), LOGIC);
  assert.equal(again.agent.pending(), null);
});

/** A room with a hero, which leaves this score. */
const scored = (score: number) => ({
  key: "logic:1",
  content: `if (isset(f5)) {
  assignn(v10, 1); load.pic(v10); draw.pic(v10); show.pic();
  load.view(0); animate.obj(0); set.view(0, 0); position(0, 80, 120); draw(0); accept.input();
}
assignn(v3, ${score});
return;
`,
});
const SCORE = {
  "logic:0": "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
  "view:0": DOT_EGO,
  "logic:1": scored(5).content,
  tests: tests({
    name: "Score",
    room: 1,
    steps: [{ action: "wait", ticks: 1 }],
    expect: { score: 5 },
  }),
};
test("no message says that the tests pass on a game that they did not run on", async (t) => {
  const works = open(
    t,
    (creator) => [write(9, "set(f41);\nreturn;\n"), creator(scored(0)), finish, "Done."],
    {
      auto: false,
      parts: SCORE,
    },
  );
  await works.agent.send("Set the flag");
  assert.match(
    works.script.conversation(-1),
    /1 test fails: Score/,
    "Finish ran it on both changes",
  );
  assert.match(works.agent.current().messages.at(-1)!.text, /^1 test fails: Score/);
  assert.ok(works.agent.pending(), "the step still waits for Apply");
  t.mock.restoreAll();
  const waits = open(t, () => [write(9, "set(f41);\nreturn;\n"), finish], {
    auto: false,
    parts: SCORE,
  });
  await waits.agent.send("Set the flag");
  assert.match(waits.agent.current().messages.at(-1)!.text, /^1 test passes\./);
  await waits.update(scored(0));
  assert.ok(waits.agent.pending());
  const { text, testReport } = waits.agent.current().messages.at(-1)!;
  assert.deepEqual([text.includes("passes"), testReport], [false, undefined]);
});

for (const [when, steps] of [
  ["and the Agent never called Finish", () => [write(9, "set(f41);\nreturn;\n")]],
  [
    "since the Agent called Finish",
    (agent: () => Agent) => [
      write(9, "set(f41);\nreturn;\n"),
      async () => agent().steer("Thank you"),
      finish,
    ],
  ],
] as const)
  test(`a step whose tests fail beside the creator's change waits and says so, ${when}`, async (t) => {
    const game = open(
      t,
      (creator) => [...steps(() => game.agent), creator(scored(0)), "Welcome."],
      { parts: SCORE },
    );
    const { session, agent } = game;
    await agent.send("Set the flag");
    assert.equal(lines(session, "logic:9"), "return;\n", "nothing goes in by itself");
    assert.ok(agent.pending(), "and nothing is thrown away");
    assert.match(agent.current().messages.at(-1)!.text, /^1 test fails: Score/);
    await agent.approve();
    assert.match(lines(session, "logic:9"), /set\(f41\)/);
  });

/** What a task sees of the running game, which installs each Update at once. */
function liveRuntime(session: ProjectSession): WorkspaceAgentRuntime {
  const game = {
    get revision() {
      return session.model.capture().lastAdmissibleBuild!.identity.revision;
    },
  };
  const worker = {};
  return useAuthoringController({
    state: { phase: "running", powerUp: {}, agentTask: null, agentLog: [], profile: "2.936" },
    getWorker: () => worker,
    getBootedGame: () => game,
    getProjectSession: () => session,
    query: async (type: string) => (type === "state" ? { room: 1 } : []),
    readFrames: async () => [],
  } as never).getAgentRuntime();
}
test("the Agent still sees the running game after its step went in beside the creator's Update", async (t) => {
  const { session, agent, script } = open(
    t,
    (creator) => [
      creator({ key: "logic:9", content: "set(f40);\nreturn;\n" }),
      propose({ key: "logic:1", content: AGENT }),
      { name: "read_room", input: { room: 1 } },
      "Done.",
    ],
    { runtimeOf: liveRuntime },
  );
  await agent.send("Greet the player");
  assert.equal(lines(session), AGENT);
  assert.doesNotMatch(script.conversation(-1), /running game changed/);
});
for (const when of ["before the step is in", "after the step is in"])
  test(`Continue goes on after an Update during an automatic Apply, ${when}, and a broken answer`, async (t) => {
    const own = { key: "logic:9", content: "set(f40);\nreturn;\n" };
    let landed = false;
    const game = open(
      t,
      () => [
        propose({ key: "logic:1", content: AGENT }),
        "CUT",
        { name: "read_room", input: { room: 1 } },
        "Done.",
      ],
      {
        runtimeOf: liveRuntime,
        beforeApprove: async () => {
          if (landed || when !== "before the step is in") return;
          landed = true;
          await game.update(own);
        },
      },
    );
    const { session, agent, script, update } = game;
    const { submit } = session;
    if (when === "after the step is in")
      session.submit = async (input) => {
        const result = await submit(input);
        session.submit = submit;
        await update(own);
        return result;
      };
    await assert.rejects(agent.send("Greet the player"), /was cut off/);
    assert.equal(read(session, "logic:9"), own.content);
    await agent.continue();
    assert.equal(script.requests.length, 4, agent.error);
    assert.doesNotMatch(script.conversation(-1), /running game changed/);
  });

test("a message waits for the pick only in the chat that has the question", async (t) => {
  const { agent } = open(t, (creator) => [
    write(1, AGENT),
    creator({ key: "logic:1", content: SAME }),
    "Done.",
  ]);
  agent.requirePick();
  await agent.send("Greet the player");
  assert.throws(() => agent.requirePick(), PickFirst);
  const chat = agent.current().id;
  agent.newChat();
  agent.requirePick();
  agent.resume(chat);
  assert.throws(() => agent.requirePick(), PickFirst);
  await applyBut(agent);
  agent.requirePick();
});

test("after a reload the review asks the same question", async (t) => {
  const { session, options, agent } = open(t, (creator) => [
    write(1, AGENT),
    creator({ key: "logic:1", content: SAME }),
    "Done.",
  ]);
  await agent.send("Greet the player");
  const reopened = createWorkspaceAgent(options);
  assert.deepEqual(reopened.pending()?.both, ["logic:1"]);
  await applyBut(reopened);
  assert.equal(lines(session), AGENT);
});

test("an Apply that cannot be saved leaves the question, the game and the typing as they were", async (t) => {
  const { session, agent } = open(t, (creator) => [
    write(1, AGENT),
    creator({ key: "logic:1", content: SAME }),
    "Done.",
  ]);
  await agent.send("Greet the player");
  const typed = { key: "logic:9", content: "set(f44);\nreturn;\n" };
  session.drafts().stage([typed]);
  const { submit } = session;
  session.submit = async () => {
    session.submit = submit;
    throw new Error("Storage is full.");
  };
  await assert.rejects(applyBut(agent), /Storage is full/);
  assert.equal(lines(session), SAME);
  assert.deepEqual(agent.pending()?.both, ["logic:1"]);
  await applyBut(agent);
  assert.equal(lines(session), AGENT);
  assert.deepEqual(session.drafts().changes(), [typed]);
});

test("Undo and Redo of the step and of typing lose nothing in any order", async (t) => {
  for (let order = 0; order < 32; order++) {
    const { session, agent } = open(t, (creator) => [
      write(1, AGENT),
      creator({ key: "logic:1", content: OTHER }),
      async () => {
        const typed = OTHER.replace("Three", "Typed three");
        session.drafts().stage([{ key: "logic:1", content: typed }]);
      },
      "Done.",
    ]);
    await session.drafts().ready;
    await agent.send("Greet the player");
    assert.equal(agent.pending(), null, agent.error);
    const state = () => JSON.stringify([documents(session), session.drafts().changes()]);
    const end = state();
    assert.match(end, /Agent one[^]*Typed three[^]*My four/);
    for (let turn = 0; turn < 5; turn++) {
      await ((order >> turn) & 1 ? session.redo() : session.undo());
      assert.deepEqual(session.drafts().waiting(), [], `order ${order}`);
    }
    for (let turn = 0; turn < 5; turn++) await session.redo();
    assert.equal(state(), end, `order ${order}`);
    t.mock.restoreAll();
  }
});
