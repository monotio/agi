import { endAtPause } from "./async.ts";
import { scheduler as testScheduler } from "node:timers/promises";
import { providerSse } from "../../test/provider-stream.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { openContainer } from "../../src/container/container.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildView } from "../../src/view/view.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { createOpenAiConversation } from "../src/agent/llmClient.ts";

test("an unanswered historical tool call is reported as unexecuted, never successful", async (t) => {
  let request: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    request = JSON.parse(String(init.body));
    return new Response(providerSse("openai", { id: "test", output: [] }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const conversation = createOpenAiConversation(
    { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
    [
      {
        type: "function_call",
        id: "item",
        call_id: "pending",
        name: "write_logic",
        arguments: '{"room":1,"source":"return;"}',
      },
    ],
  );
  await conversation.sendUserMessage("Continue inspecting.");
  const input = request["input"] as { type: string; call_id?: string; output?: string }[];
  const result = input.find(
    (item) => item.type === "function_call_output" && item.call_id === "pending",
  )!;
  assert.equal(JSON.parse(result.output!).success, false);
  assert.match(JSON.parse(result.output!).error, /not executed/);
});

test("room helper edits are transactional and may rewrite another room", async (t) => {
  const { sourceContextRevision } = await import("../../src/agent/authoringTools.ts");
  const state = createAgentSessionState();
  const original = assembleLogic("assignn(v40, 1); return;", { dictionary: new Map() }).payload;
  state.container.putResource("logic", 1, original);
  state.sources.logics.set(1, "assignn(v40, 1); return;");
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    const output =
      count === 1
        ? [
            {
              type: "function_call",
              call_id: "cross",
              name: "edit_source",
              arguments: JSON.stringify({
                kind: "logic",
                num: 1,
                expectedRevision: sourceContextRevision(
                  state,
                  "logic",
                  1,
                  "assignn(v40, 1); return;",
                ),
                edits: [{ find: "assignn(v40, 1);", replace: "assignn(v40, 2);" }],
              }),
            },
            {
              type: "function_call",
              call_id: "room",
              name: "write_logic",
              arguments: JSON.stringify({ room: 2, source: "return;" }),
            },
            {
              type: "function_call",
              call_id: "pic",
              name: "write_picture",
              arguments: JSON.stringify({ room: 2, source: "vis 1\nfill 0,0\nend" }),
            },
            {
              type: "function_call",
              call_id: "fact",
              name: "update_plan",
              arguments: JSON.stringify({
                rooms: [],
                facts: [{ name: "weather", text: "rain" }],
                quests: [],
              }),
            },
          ]
        : [
            {
              type: "function_call",
              call_id: "done",
              name: "finish",
              arguments: '{"testReasons":null}',
            },
          ];
    return new Response(providerSse("openai", { id: String(count), output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const session = new AgentSession(
    { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
    () => {},
    state,
  );
  const response = await session.handle({ op: "room", context: { room: 2, from: 1 } });
  // The source-room rewrite lands in the same transaction as the new room.
  assert.deepEqual(
    state.container.getResource("logic", 1),
    assembleLogic("assignn(v40, 2); return;", { dictionary: new Map() }).payload,
  );
  const patch = JSON.parse(response);
  assert.deepEqual(
    patch.resources.map((r: { kind: string; num: number }) => [r.kind, r.num]),
    [
      ["logic", 1],
      ["logic", 2],
      ["picture", 2],
    ],
  );
  assert.equal(state.authoring.world.facts["weather"], "rain");
});

test("a room turn is told What happens here, and never the Playing notes from the map", async (t) => {
  const bodies: string[] = [];
  let readRoomResult:
    { success?: boolean; message?: string; details?: Record<string, unknown> } | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    const output =
      bodies.length === 1
        ? [
            {
              type: "function_call",
              call_id: "inspect",
              name: "read_room",
              arguments: JSON.stringify({ room: 2, state: null, frames: null }),
            },
            {
              type: "function_call",
              call_id: "room",
              name: "write_logic",
              arguments: JSON.stringify({ room: 2, source: "return;" }),
            },
            {
              type: "function_call",
              call_id: "pic",
              name: "write_picture",
              arguments: JSON.stringify({ room: 2, source: "vis 1\nfill 0,0\nend" }),
            },
          ]
        : [
            {
              type: "function_call",
              call_id: "done",
              name: "finish",
              arguments: '{"testReasons":null}',
            },
          ];
    return new Response(providerSse("openai", { id: String(bodies.length), output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const state = createAgentSessionState();
  state.authoring.world.rooms["2"] = {
    title: "Vault",
    description: "the vault door opens on a riddle",
    exits: {},
  };
  const session = new AgentSession(
    { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
    (_type, message, data) => {
      const event = data as { tool?: string; result?: typeof readRoomResult } | undefined;
      if (event?.tool === "read_room" && event.result) readRoomResult = event.result;
      if (message.startsWith("[Runtime room] read_room") && event?.result)
        readRoomResult = event.result;
    },
    state,
  );
  // Old recorded requests may still carry playerNotes: replay ignores the field.
  await session.handle({
    op: "room",
    context: {
      room: 2,
      from: 1,
      playerNotes: ["the vault door should feel trapped"],
    },
  });
  assert.ok(bodies.length >= 2, "model receives tool output after read_room");
  const firstUser = JSON.parse(bodies[0]!).input?.[0]?.content?.[0]?.text ?? bodies[0]!;
  assert.match(
    firstUser,
    /the vault door opens on a riddle/,
    "the creator's words are in the first request, before the model reads anything",
  );
  assert.doesNotMatch(
    firstUser,
    /the vault door should feel trapped/,
    "the map's playing note never enters the room turn's request",
  );
  assert.doesNotMatch(firstUser, /"playerNotes"/);
  assert.match(
    bodies[1]!,
    /the vault door opens on a riddle/,
    "read_room delivers the planned room's What happens here",
  );
  assert.doesNotMatch(bodies[1]!, /the vault door should feel trapped/);
  assert.doesNotMatch(bodies[1]!, /playerNotes/);
  assert.equal(readRoomResult?.success, true);
  assert.equal(
    (readRoomResult?.details?.["intent"] as { description?: string } | undefined)?.description,
    "the vault door opens on a riddle",
  );
  assert.equal(Object.hasOwn(readRoomResult?.details ?? {}, "playerNotes"), false);
  assert.doesNotMatch(readRoomResult?.message ?? "", /playerNotes/);
});

test("a room finish waits until the model has read a failure from its own batch", async (t) => {
  const bodies: string[] = [];
  const call = (call_id: string, name: string, input: unknown) => ({
    type: "function_call",
    call_id,
    name,
    arguments: JSON.stringify(input),
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    const output =
      bodies.length === 1
        ? [
            call("room", "write_logic", { room: 2, source: "return;" }),
            call("pic", "write_picture", { room: 2, source: "vis 1\nfill 0,0\nend" }),
            call("words", "write_logic", {
              room: 2,
              source: 'if (said("sparkle")) { print("Sparkle"); } return;',
            }),
            call("done", "finish", { testReasons: null }),
          ]
        : [
            call("done2", "finish", { testReasons: null }),
            call("late", "write_words", { words: ["late"], groups: null }),
          ];
    return new Response(providerSse("openai", { id: String(bodies.length), output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const session = new AgentSession(
    { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
    () => {},
    createAgentSessionState(),
  );
  await session.handle({ op: "room", context: { room: 2, from: 1 } });
  assert.equal(bodies.length, 2, "the failure reached the model before the room was committed");
  assert.match(bodies[1]!, /Not finished: write_logic failed earlier in this batch/);
  assert.equal(session.state.sources.words.has("late"), false, "nothing runs after finish");
});

test("stub genesis installs the harness base template before the stub's room", async () => {
  const session = new AgentSession(
    { provider: "stub", model: "offline-stub", apiKey: "" },
    () => {},
  );
  await session.startGenesis("");
  // The default boot/menu/fallback logic, death logic and death sound are
  // supplied before the stub authors its room, picture and ego view.
  for (const [kind, num] of [
    ["logic", 0],
    ["logic", 255],
    ["sound", 255],
  ] as const)
    assert.ok(
      session.state.container.getResource(kind, num),
      `${kind} ${num} came from the template`,
    );
  assert.ok(session.state.sources.logics.has(0), "logic 0 source is on record");
  assert.ok(session.state.container.getResource("logic", 1), "the stub's room 1");
});

test("an offline room joins the session's game", async () => {
  const session = new AgentSession(
    { provider: "stub", model: "offline-stub", apiKey: "" },
    () => {},
  );
  await session.startGenesis("");
  await session.handle({ op: "room", context: { room: 2, from: 1 } });
  assert.ok(session.state.container.getResource("logic", 2));
});

test("Genesis executes advertised room inspection through the shared asynchronous dispatcher", async (t) => {
  let requests = 0;
  let result: { success?: boolean; error?: string } | undefined;
  t.mock.method(globalThis, "fetch", async () => {
    // A 400 ends the bounded test; the SDK retries connection errors.
    if (++requests > 1) return new Response("End this bounded inspection test.", { status: 400 });
    // The one-flow genesis turn's read_room is the call under test.
    const output = [
      {
        type: "function_call",
        call_id: "context",
        name: "read_room",
        arguments: '{"room":1}',
      },
    ];
    return new Response(providerSse("openai", { id: `genesis-${requests}`, output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const session = new AgentSession(
    { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
    (_type, message, data) => {
      const event = data as { result?: typeof result } | undefined;
      if (message.startsWith("[Genesis] read_room") && event?.result) result = event.result;
    },
  );
  await assert.rejects(endAtPause(session, session.startGenesis("A quiet courtyard.")));
  assert.equal(requests, 2);
  assert.equal(result?.success, true, result?.error ?? "room context was not returned");
});

test("genesis is one turn: the world plan and resource writes share the tool surface", async (t) => {
  const requests: { tool_choice?: { tools: { name: string }[] }; input: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    // A 400 ends the bounded test; the SDK retries connection errors.
    if (requests.length > 1) return new Response("End this bounded genesis test.", { status: 400 });
    // One flow: update_plan and a resource write land in the same turn —
    // no plan phase gates either of them.
    const output = [
      {
        type: "function_call",
        call_id: "world",
        name: "update_plan",
        arguments: JSON.stringify({
          rooms: [
            {
              num: 1,
              title: "Dock",
              description: "Where it starts.",
              exits: [{ name: "east", room: 2 }],
            },
            { num: 2, title: "Tide Room", description: "The next stop.", exits: [] },
          ],
          facts: [],
          quests: [],
        }),
      },
      {
        type: "function_call",
        call_id: "words",
        name: "write_words",
        arguments: '{"words":["dock"],"groups":null}',
      },
    ];
    return new Response(providerSse("openai", { id: `p${requests.length}`, output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const session = new AgentSession(
    { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
    () => {},
  );
  await assert.rejects(endAtPause(session, session.startGenesis("A dockside mystery.")));
  const tools = requests[0]!.tool_choice!.tools.map((tool) => tool.name);
  assert.ok(tools.includes("update_plan"));
  assert.ok(tools.includes("write_logic"), "resource tools share the genesis surface");
  // Both calls ran: the plan recorded and the write landed in one turn.
  assert.equal(session.state.authoring.world.rooms["1"]?.title, "Dock");
  assert.equal(session.state.authoring.world.rooms["2"]?.title, "Tide Room");
  assert.ok(session.state.sources.words.has("dock"));
  assert.equal(requests.length, 2, "one turn — the plan never takes a provider round of its own");
});

test("a genesis finish waits until the model has read a failure from its own batch", async (t) => {
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    // A 400 ends the bounded test; the SDK retries connection errors.
    if (bodies.length > 1) return new Response("End this bounded genesis test.", { status: 400 });
    const output = [
      {
        type: "function_call",
        call_id: "write",
        name: "write_logic",
        arguments: JSON.stringify({
          room: 1,
          source: 'if (said("sparkle")) { print("Sparkle"); } return;',
        }),
      },
      {
        type: "function_call",
        call_id: "finish",
        name: "finish",
        arguments: '{"testReasons":null}',
      },
    ];
    return new Response(providerSse("openai", { id: `g${bodies.length}`, output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const session = new AgentSession(
    { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
    () => {},
  );
  await assert.rejects(endAtPause(session, session.startGenesis("A dockside mystery.")));
  assert.equal(bodies.length, 2, "the failure reached the model before genesis ended");
  assert.match(bodies[1]!, /Not finished: write_logic failed earlier in this batch/);
  assert.equal(session.state.genesisComplete, false);
});

test("a map edit is refused while a room is being written, and kept afterwards", async (t) => {
  // Hold the room's first request open; a plan committed now would be
  // overwritten when the finished room is adopted.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.mock.method(globalThis, "fetch", async () => {
    await gate;
    return new Response("{}", { status: 400 });
  });
  const state = createAgentSessionState();
  state.authoring.world.rooms["1"] = { title: "Hall", description: "", exits: {} };
  const session = new AgentSession(
    { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" },
    () => {},
    state,
  );
  const { createWorldDraft, draftRenameRoom } = await import("../../src/agent/worldPlan.ts");
  const build = session.handle({ op: "room", context: { room: 2, from: 1 } });
  try {
    // The request is in flight: the map's edit is refused.
    await testScheduler.yield();
    const draft = createWorldDraft(state.authoring.world);
    assert.equal(draftRenameRoom(draft, 1, "Parlor"), null);
    assert.equal(session.commitPlanDraft(draft).status, "busy");
  } finally {
    release();
  }
  await assert.rejects(build);
  // The map is editable again once the build has ended.
  const second = createWorldDraft(state.authoring.world);
  assert.equal(draftRenameRoom(second, 1, "Parlor"), null);
  assert.equal(session.commitPlanDraft(second).status, "committed");
  assert.equal(state.authoring.world.rooms["1"]?.title, "Parlor");
});

test("a finished turn's adopt keeps a live map edit the turn never touched", async () => {
  const { adoptTurnState, forkAgentState } = await import("../src/agent/sessionState.ts");
  const { worldRevision } = await import("../../src/agent/worldPlan.ts");
  const live = createAgentSessionState();
  live.authoring.world.rooms["1"] = { title: "Hall", description: "", exits: {} };
  const staged = forkAgentState(live);
  const fork = worldRevision(live.authoring.world);
  // The player edits while the turn runs; the turn's tools never touch world.
  live.authoring.world.rooms["2"] = { title: "Vault", description: "", exits: {} };
  assert.equal(adoptTurnState(live, staged, fork), false);
  assert.equal(live.authoring.world.rooms["2"]?.title, "Vault");
  // Both writing world is a conflict — the player's visible world wins and
  // the caller is told.
  const again = forkAgentState(live);
  const fork2 = worldRevision(live.authoring.world);
  live.authoring.world.rooms["3"] = { title: "Crypt", description: "", exits: {} };
  again.authoring.world.rooms["4"] = { title: "Tower", description: "", exits: {} };
  assert.equal(adoptTurnState(live, again, fork2), true);
  assert.equal(live.authoring.world.rooms["3"]?.title, "Crypt");
  assert.equal(live.authoring.world.rooms["4"], undefined);
});

test("a turn cannot commit a LOGIC it made unreadable, and one the game never had stays as it is", async () => {
  const { changedResources, forkAgentState } = await import("../src/agent/sessionState.ts");
  const live = createAgentSessionState();
  live.container.putResource(
    "logic",
    1,
    assembleLogic("return;", { dictionary: new Map() }).payload,
  );
  /** Point a LOGIC at VOL.3, which the game does not have. */
  const lose = (state: typeof live, logic: number) =>
    state.container.files.get("LOGDIR")!.set([0x30, 0, 0], logic * 3);
  lose(live, 9);
  const staged = forkAgentState(live);
  const view = buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] });
  staged.container.putResource("view", 1, view);
  assert.deepEqual(changedResources(live, staged), [{ kind: "view", num: 1, payload: view }]);
  lose(staged, 1);
  assert.throws(() => changedResources(live, staged), /invalid or removed logic 1/);
});

test("adoptAuthoredData verifies the adopted revision and leaves the hold for the caller", async () => {
  const session = new AgentSession(
    { provider: "stub", model: "offline-stub", apiKey: "" },
    () => {},
  );
  await session.startGenesis("");
  const files = Object.fromEntries(session.state.getFiles());
  const revision = session.resourceSet();
  const snapshot = session.snapshotAuthoring();
  const planned = JSON.stringify(session.state.authoring);
  const ROOM = { op: "room", context: { room: 2, from: 1 } } as const;

  // The hold blocks every build: a session in the middle of an adoption cannot author.
  session.holdAdoption("the swap is still landing");
  await assert.rejects(session.handle(ROOM), /still landing/);

  // Bytes that are not the revision the worker adopted refuse before the
  // session's state moves — the hold survives the refusal.
  const foreign = openContainer(new Map(Object.entries(files)));
  foreign.putResource("logic", 7, assembleLogic("return;", { dictionary: new Map() }).payload);
  assert.throws(
    () => session.adoptAuthoredData(Object.fromEntries(foreign.files), [], snapshot, revision),
    /do not match the revision/,
  );
  await assert.rejects(session.handle(ROOM), /still landing/);

  // The matching revision installs — the hold is the caller's to release
  // once the whole transaction lands.
  session.adoptAuthoredData(files, [], snapshot, revision);
  await assert.rejects(session.handle(ROOM), /still landing/);
  session.releaseAdoption();
  assert.equal(JSON.stringify(session.state.authoring), planned);
});

test("adoptAuthoredData without a snapshot carries same-revision state, rebuilds foreign bytes clean", async () => {
  const session = new AgentSession(
    { provider: "stub", model: "offline-stub", apiKey: "" },
    () => {},
  );
  await session.startGenesis("");
  const files = Object.fromEntries(session.state.getFiles());
  const planned = JSON.stringify(session.state.authoring);

  // Same bytes, no checkpoint: the session's state already describes them —
  // it carries, keeping the plan.
  session.adoptAuthoredData(files, [], undefined, session.resourceSet());
  assert.equal(JSON.stringify(session.state.authoring), planned);

  // Foreign bytes, no checkpoint: nothing on the tape names this revision —
  // the session rebuilds clean rather than author a future it cannot see.
  const foreign = openContainer(new Map(Object.entries(files)));
  foreign.putResource("logic", 7, assembleLogic("return;", { dictionary: new Map() }).payload);
  session.adoptAuthoredData(Object.fromEntries(foreign.files), []);
  assert.notEqual(JSON.stringify(session.state.authoring), planned);
});

test("a session keeps the game's interpreter override through adoption and reconfiguration", () => {
  // A synthetic v2 game detects as 2.936; the override must win everywhere
  // the session rebuilds its state, or tools compile for the wrong build.
  const files = Object.fromEntries(openContainer(new Map()).files);
  files["WORDS.TOK"] = buildWordsTok([]);
  const config = { provider: "stub", model: "offline-stub", apiKey: "" } as const;
  const session = AgentSession.fromAuthoredData(
    config,
    () => {},
    files,
    [],
    undefined,
    undefined,
    undefined,
    "2.089",
  );
  assert.equal(session.state.profile.id, "2.089");
  session.adoptAuthoredData(files, []);
  assert.equal(session.state.profile.id, "2.089");
  const replacement = session.reconfigure({ ...config, model: "offline-stub-2" });
  replacement.adoptAuthoredData(files, []);
  assert.equal(replacement.state.profile.id, "2.089");
  const automatic = AgentSession.fromAuthoredData(config, () => {}, files, []);
  assert.equal(automatic.state.profile.id, "2.936");
});

for (const provider of ["openai", "anthropic"] as const) {
  for (const boundary of ["notification", "commit"] as const) {
    test(`${provider}: a room stopped at ${boundary} leaves the game unchanged`, async (t) => {
      const state = createAgentSessionState();
      const before = [...state.getFiles()].map(([key, bytes]) => [key, [...bytes]]);
      let requests = 0;
      const call = (name: string, input: unknown) =>
        provider === "openai"
          ? {
              type: "function_call",
              call_id: `${name}-${requests}`,
              name,
              arguments: JSON.stringify(input),
            }
          : { type: "tool_use", id: `${name}-${requests}`, name, input };
      t.mock.method(globalThis, "fetch", async () => {
        requests++;
        const calls =
          boundary === "notification"
            ? [call("write_words", { words: ["lamp"], groups: null })]
            : requests === 1
              ? [
                  call("write_logic", { room: 2, source: "return;" }),
                  call("write_picture", { room: 2, source: "vis 1\nfill 0,0\nend" }),
                ]
              : [call("finish", { testReasons: null })];
        return new Response(
          providerSse(
            provider,
            provider === "openai"
              ? { id: String(requests), output: calls }
              : { id: String(requests), type: "message", role: "assistant", content: calls },
          ),
          { headers: { "content-type": "text/event-stream" } },
        );
      });
      const results: string[] = [];
      const session = new AgentSession(
        {
          provider,
          model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
          apiKey: "offline",
        },
        (kind, message) => {
          if (
            boundary === "notification" &&
            kind === "request" &&
            message === "[Room tool] write_words"
          )
            session.task.cancel();
          if (kind === "response" && message.startsWith("[Room tool]")) results.push(message);
        },
        state,
      );
      let gates = 0;
      await assert.rejects(
        session.handle({ op: "room", context: { room: 2, from: 1 } }, async () => {
          gates++;
          if (boundary === "commit") session.task.cancel();
        }),
        /cancel/i,
      );
      if (boundary === "notification")
        assert.deepEqual(results, [], "the announced tool never ran");
      else assert.equal(gates, 1, "the finished room reached the save");
      assert.deepEqual(
        [...state.getFiles()].map(([key, bytes]) => [key, [...bytes]]),
        before,
      );
    });
  }
}

test("offline Genesis cancellation prevents the plan and resource commit", async () => {
  const state = createAgentSessionState();
  let before: [string, Uint8Array][] = [];
  const session = new AgentSession(
    { provider: "stub", model: "stub", apiKey: "" },
    (kind, message) => {
      if (kind === "request" && message === "Starting Genesis using offline StubAgent") {
        before = [...state.getFiles()].map(([key, bytes]) => [key, bytes.slice()]);
        session.task.cancel();
      }
    },
    state,
  );
  await assert.rejects(session.startGenesis("Test"), /cancel/i);
  assert.equal(state.genesisComplete, false);
  assert.deepEqual([...state.getFiles()], before);
});

for (const mode of ["genesis", "room"] as const)
  test(`Agent finish status starts the ${mode} chat reply while creator tests stay red`, async (t) => {
    let requests = 0;
    const call = (name: string, input: unknown) => ({
      type: "function_call",
      call_id: `${name}-${requests}`,
      name,
      arguments: JSON.stringify(input),
    });
    t.mock.method(globalThis, "fetch", async () => {
      requests++;
      const output =
        mode === "room" && requests === 1
          ? [
              call("write_logic", { room: 2, source: "return;" }),
              call("write_picture", { room: 2, source: "vis 1\nfill 0,0\nend" }),
            ]
          : [
              call("finish", {
                testReasons: [{ test: "Future room", reason: "needs room 5." }],
              }),
            ];
      return new Response(providerSse("openai", { id: String(requests), output }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const state = createAgentSessionState();
    state.readCommittedTests = () =>
      JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: [{ name: "Future room", room: 5, steps: [] }],
      });
    state.finishTestsBase = null;
    const session = new AgentSession(
      { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
      () => {},
      state,
    );
    if (mode === "genesis") {
      await session.startGenesis("A simple mystery.");
      assert.match(session.getMessages().at(-1)?.text ?? "", /^1 test fails: Future room/);
    } else {
      await session.handle({ op: "room", context: { room: 2, from: 1 } });
      assert.match(
        session.getBackgroundChats().at(-1)?.messages.at(-1)?.text ?? "",
        /^1 test fails: Future room/,
      );
    }
  });

for (const mode of ["room", "genesis"] as const)
  test(`Only the creator changes tests: the direct ${mode} driver refuses deleting a saved red test and keeps game edits`, async (t) => {
    const { installBoilerplateSeed } = await import("../../src/agent/baseTemplate.ts");
    const { readStoredTests } = await import("../../src/agent/gameTestsRunner.ts");
    const state = createAgentSessionState();
    if (mode === "genesis") installBoilerplateSeed(state);
    else state.genesisComplete = true;
    const document = JSON.stringify({
      format: "monotio.agi.tests.v2",
      tests: [{ name: "Future room", room: 5, steps: [] }],
    });
    state.testsPayload = new TextEncoder().encode(document);
    state.readCommittedTests = () => document;
    state.finishTestsBase = document;
    const bodies: string[] = [];
    const call = (name: string, input: unknown) => ({
      type: "function_call",
      name,
      call_id: `${name}-${bodies.length}`,
      arguments: JSON.stringify(input),
    });
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      const output =
        bodies.length === 1
          ? [
              ...(mode === "room"
                ? [
                    call("write_logic", { room: 2, source: "return;" }),
                    call("write_picture", { room: 2, source: "vis 1\nfill 0,0\nend" }),
                  ]
                : []),
              call("write_game_tests", { mode: "remove", names: ["Future room"], tests: null }),
            ]
          : [
              call("finish", {
                testReasons: [{ test: "Future room", reason: "room 5 has not been built." }],
              }),
            ];
      return new Response(providerSse("openai", { id: String(bodies.length), output }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const session = new AgentSession(
      { provider: "openai", apiKey: "placeholder", model: "gpt-6-sol" },
      () => {},
      state,
    );
    if (mode === "genesis") await session.startGenesis("A simple mystery.");
    else await session.handle({ op: "room", context: { room: 2, from: 1 } });
    assert.deepEqual(
      readStoredTests(state).map((test) => test.name),
      ["Future room"],
    );
    assert.match(bodies[1]!, /creator review/i);
    assert.ok(state.container.getResource("logic", mode === "room" ? 2 : 1));
  });
