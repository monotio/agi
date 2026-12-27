import { installIndexedDbFixture } from "./indexedDbFixture.ts";
const draftRecords = installIndexedDbFixture();
import { AgentRun } from "../src/agent/agentRun.ts";
import { MODEL_CAPABILITIES } from "../../src/agent/modelEffort.ts";
import { providerSse } from "../../test/provider-stream.ts";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  borrowWorkspaceAgent,
  createWorkspaceAgent,
  type WorkspaceAgentRuntime,
} from "../src/agent/workspaceAgent.ts";
import { useAuthoringController } from "../src/authoring/useAuthoringController.ts";
import { ProviderRequestError } from "../src/agent/providerFailure.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import type { CachedGameData, BootedGame } from "../src/project/gameTypes.ts";
import { migrateAgentChats, readAgentChats, type AgentChats } from "../../src/agent/chats.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { readInventoryObjects } from "../../src/authoring/inventory.ts";
import { buildWordsTok, parseWordsTok } from "../../src/logic/words.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type { UnifiedConversation, LlmTurnResult } from "../src/agent/llmClient.ts";
import { LlmRefusalError } from "../src/agent/llmClient.ts";
import type { AgentToolResult } from "../../src/agent/agentState.ts";
import { gameTestReviewChanges } from "../../src/agent/gameTestReview.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { capturedResourceDocuments } from "../src/agent/agentResultPreview.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { wordsTaskReply } from "../src/studio/workspace/wordsPrompts.ts";
import { validateTranscript } from "../../src/agent/transcript.ts";
import { buildView } from "../../src/view/view.ts";
import { compileViewSource } from "../../src/view/viewSource.ts";
import { SELECTION_TOOLS } from "../../src/agent/selectionTools.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { StaleProposalError } from "../../src/authoring/projectModel.ts";
import { projectPlan } from "../../src/authoring/world.ts";
import { useAutoApply } from "../src/settings/autoApply.ts";
import { BRIDGE_SOURCE, ROBOT_VIEW } from "../../test/studioAgentFixtures.ts";

let seq = 0;

// Most of these tests are about a change that asks first; the others turn the setting on.
beforeEach(() => useAutoApply().setEnabled(false));

for (const mode of ["review", "auto", "background"] as const) {
  for (const failure of ["exit", "tests"] as const) {
    test(`${mode}: ${failure === "tests" ? "Agent finish names failing tests while game edits remain available" : "Unimplemented exits block final admission"}`, async () => {
      const { session } = fixture();
      await session.submit({
        proposal: session.model.propose(session.model.capture(), "Room", [
          { key: "logic:1", content: "return;" },
        ]),
        label: "Room",
        origin: "logic",
        author: "creator",
      });
      const before = session.model.capture().documentId;
      const commits = session.history.capture().commits.length;
      const results: { toolCallId: string; result: { success: boolean } }[] = [];
      const call =
        failure === "exit"
          ? {
              id: "edit",
              name: "update_plan",
              input: {
                rooms: [
                  {
                    num: 1,
                    title: "Start",
                    description: "Start",
                    exits: [{ name: "north", room: 2 }],
                  },
                ],
                facts: [],
                quests: [],
              },
            }
          : {
              id: "edit",
              name: "write_game_tests",
              input: {
                mode: "merge",
                names: null,
                tests: [
                  {
                    name: "Impossible score",
                    room: 1,
                    spawnX: null,
                    spawnY: null,
                    steps: [{ action: "wait", ticks: 1 }],
                    expect: { score: 99 },
                    cycleBudget: 100,
                  },
                ],
              },
            };
      let round = 0;
      const agent = createWorkspaceAgent({
        session,
        profileId: "2.936",
        config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
        conversation: () => ({
          setAvailableTools() {},
          getTranscript: () => [],
          async sendUserMessage() {
            return { toolCalls: [call] };
          },
          appendToolResults(entries) {
            results.push(...entries);
            assert.equal(
              entries.find((entry) => entry.toolCallId === "edit")?.result.success ?? true,
              true,
              JSON.stringify(entries),
            );
          },
          async complete() {
            return round++ === 0
              ? {
                  toolCalls: [
                    {
                      id: "finish",
                      name: "finish",
                      input: {
                        testReasons:
                          failure === "tests"
                            ? [
                                {
                                  test: "Impossible score",
                                  reason: "needs the score implementation.",
                                },
                              ]
                            : null,
                      },
                    },
                  ],
                }
              : { text: "Done", toolCalls: [] };
          },
        }),
      });
      agent.autoApprove = mode === "auto";
      try {
        if (failure === "tests") {
          await (mode === "background" ? agent.background("Task", "Edit") : agent.send("Edit"));
          assert.equal(
            results.find((entry) => entry.toolCallId === "finish")?.result.success,
            true,
          );
          if (mode === "review") await agent.approve();
          assert.match(String(session.model.capture().read("tests")?.content), /Impossible score/);
        } else {
          await (mode === "background" ? agent.background("Task", "Edit") : agent.send("Edit"));
          assert.equal(
            results.find((entry) => entry.toolCallId === "finish")?.result.success,
            false,
          );
          assert.equal(session.model.capture().documentId, before);
          assert.equal(session.history.capture().commits.length, commits);
          assert.equal(agent.pending(), null);
          assert.match(agent.error ?? "", /Handover rejected/);
        }
      } finally {
        session.dispose();
      }
    });
  }
}

test("successful workspace finish ends the tool batch and provider turn", async () => {
  const { session } = fixture();
  const results: {
    toolCallId: string;
    result: { success: boolean; error?: string | undefined };
  }[] = [];
  let completions = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "edit",
              name: "write_picture",
              input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
            },
            { id: "finish", name: "finish", input: { testReasons: null } },
            {
              id: "late",
              name: "write_picture",
              input: { room: 1, source: "vis 3\nfill 0,0\nend\n" },
            },
          ],
        };
      },
      appendToolResults(entries) {
        results.push(...entries);
      },
      async complete() {
        completions++;
        return { text: "Done", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Recolor");
    assert.equal(results.find((entry) => entry.toolCallId === "finish")?.result.success, true);
    assert.equal(results.find((entry) => entry.toolCallId === "late")?.result.success, false);
    assert.match(
      results.find((entry) => entry.toolCallId === "late")?.result.error ?? "",
      /successful finish/,
    );
    assert.equal(completions, 0);
    assert.equal(
      agent
        .pending()
        ?.changes()
        .find((change) => change.key === "picture:1")?.content,
      "vis 2\nfill 0,0\nend\n",
    );
  } finally {
    session.dispose();
  }
});

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} finish waits until the model has read a failure from its own batch`, async (t) => {
    // Bad case: a write failed (its word was not registered) and the same
    // batch ended with finish. The finish passed on the unchanged project, the
    // failure never reached the model, and the turn ended in an empty reply.
    const { session } = fixture();
    const unregistered = 'if (said("sparkle")) { print("Sparkle"); } return;';
    const repaired = 'if (said("look")) { print("Sparkle"); } return;';
    const batches = [
      [
        { id: "write", name: "write_logic", input: { room: 1, source: unregistered } },
        { id: "finish", name: "finish", input: { testReasons: null } },
      ],
      [
        { id: "repair", name: "write_logic", input: { room: 1, source: repaired } },
        { id: "finish2", name: "finish", input: { testReasons: null } },
      ],
    ];
    const bodies: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(String(init.body));
      const calls = batches[bodies.length - 1] ?? [];
      const body =
        provider === "openai"
          ? {
              id: `r${bodies.length}`,
              output: calls.length
                ? calls.map((call) => ({
                    type: "function_call",
                    call_id: call.id,
                    name: call.name,
                    arguments: JSON.stringify(call.input),
                  }))
                : [
                    {
                      type: "message",
                      role: "assistant",
                      content: [{ type: "output_text", text: "Done." }],
                    },
                  ],
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              id: `r${bodies.length}`,
              type: "message",
              role: "assistant",
              stop_reason: calls.length ? "tool_use" : "end_turn",
              content: calls.length
                ? calls.map((call) => ({ type: "tool_use", ...call }))
                : [{ type: "text", text: "Done." }],
              usage: { input_tokens: 1, output_tokens: 1 },
            };
      return new Response(providerSse(provider, body), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({
        provider,
        model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
        apiKey: "offline",
      }),
    });
    try {
      await agent.send("Make the room answer LOOK with a sparkle");
      assert.equal(bodies.length, 2, "the model received the failure before the turn ended");
      const second = bodies[1]!;
      assert.match(second, /sparkle/);
      assert.match(second, /Not finished: write_logic failed earlier in this batch/);
      // Every call keeps its paired result, the refused finish included.
      for (const id of ["write", "finish"]) assert.match(second, new RegExp(`"${id}"`));
      const logic = agent
        .pending()
        ?.changes()
        .find((change) => change.key === "logic:1");
      assert.ok(logic, "the repaired write reached review");
      assert.ok(agent.progress.some((note) => /write_logic failed: .*sparkle/i.test(note)));
    } finally {
      session.dispose();
    }
  });
}

for (const readOnly of [false, true]) {
  test(`${readOnly ? "Ask" : "an edit"} turn that ends with an empty reply says so plainly`, async () => {
    const { session } = fixture();
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        async sendUserMessage() {
          return { text: "", toolCalls: [], stopReason: "end_turn" };
        },
        appendToolResults() {},
        async complete() {
          return { text: "", toolCalls: [] };
        },
      }),
    });
    try {
      const reply = readOnly ? await agent.ask("What is here?") : await agent.send("Add a tree");
      const expected = readOnly
        ? "The agent ended its turn without an answer. Ask again."
        : "The agent ended its turn without a reply or a change. Ask again, or describe the change differently.";
      assert.equal(agent.current().messages.at(-1)?.text, expected);
      if (readOnly) assert.equal(reply, expected);
      assert.equal(agent.pending(), null);
      assert.match(agent.progress.at(-1) ?? "", /empty reply.*end_turn/);
    } finally {
      session.dispose();
    }
  });
}

test("a passing finish with no change and no reply says the agent finished without a change", async () => {
  const { session } = fixture();
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return { toolCalls: [{ id: "finish", name: "finish", input: { testReasons: null } }] };
      },
      appendToolResults() {},
      async complete() {
        return { text: "Unreachable", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Add a tree");
    assert.equal(
      agent.current().messages.at(-1)?.text,
      "The agent finished without changing anything. Ask again, or describe the change differently.",
    );
  } finally {
    session.dispose();
  }
});

for (const cause of [
  "withdrawn after an error",
  "a failed write after a red test run",
  "a failed write after a withdrawal",
  "a test run with bad arguments",
  "a passing finish after an error",
  "output limit",
  "output limit in Ask",
  "refusal",
] as const)
  test(`a turn that stops without a change names the cause: ${cause}`, async () => {
    const { session } = fixture();
    const sparkle = {
      id: "write",
      name: "write_logic",
      input: { room: 1, source: 'if (said("sparkle")) { print("Hi"); } return;' },
    };
    if (cause === "a failed write after a red test run")
      await session.submit({
        proposal: session.model.propose(session.model.capture(), "Creator test", [
          { key: "logic:1", content: "return;" },
          {
            key: "tests",
            content: JSON.stringify({
              format: "monotio.agi.tests.v2",
              tests: [{ name: "Open door", room: 1, steps: [], expect: { score: 99 } }],
            }),
          },
        ]),
        label: "Creator test",
        origin: "guided",
        author: "creator",
      });
    const turns: LlmTurnResult[] =
      cause === "a failed write after a red test run"
        ? [
            {
              toolCalls: [{ id: "run", name: "run_game_tests", input: { names: null } }, sparkle],
            },
            { text: "", toolCalls: [], stopReason: "end_turn" },
          ]
        : cause === "withdrawn after an error" || cause === "a failed write after a withdrawal"
          ? [
              ...(cause === "withdrawn after an error"
                ? [sparkle, { id: "withdraw", name: "withdraw_changes", input: {} }]
                : [
                    { id: "plain", name: "write_logic", input: { room: 1, source: "return;" } },
                    { id: "withdraw", name: "withdraw_changes", input: {} },
                    sparkle,
                  ]
              ).map((call) => ({ toolCalls: [call] })),
              { text: "", toolCalls: [], stopReason: "end_turn" },
            ]
          : cause === "a test run with bad arguments"
            ? [
                {
                  toolCalls: [{ id: "run", name: "run_game_tests", input: { names: "Open door" } }],
                },
                { text: "", toolCalls: [], stopReason: "end_turn" },
              ]
            : cause === "a passing finish after an error"
              ? [
                  { toolCalls: [sparkle] },
                  {
                    toolCalls: [{ id: "finish", name: "finish", input: { testReasons: null } }],
                    stopReason: "end_turn",
                  },
                ]
              : [
                  {
                    text: "",
                    toolCalls: [],
                    stopReason: cause === "refusal" ? "refusal" : "max_tokens",
                  },
                ];
    let round = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return turns[round++]!;
        },
        async complete() {
          return turns[round++]!;
        },
      }),
    });
    try {
      if (cause === "output limit in Ask") await agent.ask("Why does LOOK not sparkle?");
      else await agent.send("Make LOOK sparkle");
      const text = agent.current().messages.at(-1)?.text ?? "";
      if (
        cause === "a failed write after a red test run" ||
        cause === "a failed write after a withdrawal"
      )
        assert.match(
          text,
          /^The agent stopped after this error: .*sparkle.*\. Ask again, or describe the change differently\.$/,
        );
      else if (cause === "a test run with bad arguments")
        assert.match(
          text,
          /^The agent stopped after this error: names must be array or null, got string\. Ask again/,
        );
      else if (cause === "a passing finish after an error")
        assert.equal(
          text,
          "The agent finished without changing anything. Ask again, or describe the change differently.",
        );
      else if (cause === "withdrawn after an error")
        assert.match(
          text,
          /^The agent withdrew its changes after this error: .*sparkle.*\. Ask again, or describe the change differently\.$/,
        );
      else
        assert.equal(
          text,
          {
            "output limit":
              "The agent reached its reply length limit before it finished. Ask for a smaller change.",
            "output limit in Ask":
              "The agent reached its reply length limit before it finished. Ask a shorter question.",
            refusal: "The agent declined this request. Describe it differently.",
          }[cause],
        );
      assert.equal(agent.pending(), null);
    } finally {
      session.dispose();
    }
  });

for (const mode of ["review", "auto"] as const)
  test(`an exit that the creator planned to an unbuilt room stops no change of the Agent elsewhere: ${mode}`, async () => {
    const { session } = fixture();
    const rooms = {
      1: { title: "Gate", description: "", exits: { north: 3 } },
      2: { title: "Hall", description: "", exits: {} },
      3: { title: "Attic", description: "", exits: {} },
    };
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Rooms", [
        { key: "world", content: JSON.stringify({ rooms }) },
        { key: "logic:1", content: "return;" },
        { key: "logic:2", content: "return;" },
      ]),
      label: "Rooms",
      origin: "logic",
      author: "creator",
    });
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "edit",
                name: "write_logic",
                input: { room: 2, source: "reset(f90); return;" },
              },
              { id: "finish", name: "finish", input: { testReasons: null } },
            ],
          };
        },
        appendToolResults() {},
        async complete() {
          return { text: "Done", toolCalls: [] };
        },
      }),
    });
    agent.autoApprove = mode === "auto";
    try {
      await agent.send("Change the hall");
      assert.equal(agent.error ?? "", "");
      if (mode === "review") await agent.approve();
      assert.match(String(session.model.capture().read("logic:2")!.content), /reset\(f90\)/);
    } finally {
      session.dispose();
    }
  });

test("partial approval validates the selected candidate's handover", async () => {
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Rooms", [
      { key: "logic:1", content: "return;" },
      { key: "logic:2", content: "return;" },
    ]),
    label: "Rooms",
    origin: "logic",
    author: "creator",
  });
  const before = session.model.capture().documentId;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "proposal",
              name: "propose_changes",
              input: {
                label: "Connect",
                changes: [
                  {
                    key: "world",
                    content: JSON.stringify({
                      rooms: { "1": { title: "Start", description: "Start", exits: { north: 2 } } },
                      facts: {},
                      quests: {},
                    }),
                  },
                  { key: "logic:1", content: "new.room(2); return;" },
                ],
              },
            },
          ],
        };
      },
      appendToolResults() {},
      async complete() {
        return { text: "Connected", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Connect rooms");
    assert.ok(agent.pending());
    await assert.rejects(agent.approve(["world"]), /Handover rejected/);
    assert.equal(session.model.capture().documentId, before);
    await agent.approve();
    assert.notEqual(session.model.capture().documentId, before);
  } finally {
    session.dispose();
  }
});
test("offline editing reads native vocabulary and changes the attached room", async () => {
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Native room", [
      {
        key: "logic:1",
        content: assembleLogic('if (said(2)) { print("Original response"); } return;', {
          dictionary: new Map(),
        }).payload,
      },
      { key: "words", content: buildWordsTok([{ word: "look", id: 2 }]) },
    ]),
    label: "Native room",
    origin: "logic",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await agent.send("Typing look at sign should describe it.", "Current room 1");
  const changes = agent.pending()!.changes();
  assert.match(
    String(changes.find((change) => change.key === "logic:1")?.content),
    /Original response/,
  );
  assert.match(
    String(changes.find((change) => change.key === "logic:1")?.content),
    /said\("look", "sign"\)/,
  );
  assert.ok(
    JSON.parse(String(changes.find((change) => change.key === "words")?.content)).some(
      ([word]: [string, number]) => word === "sign",
    ),
  );
  session.dispose();
});
test("offline editing changes a game with too many parts and too long a room for one answer", async () => {
  const { session } = fixture();
  const lines = Array.from(
    { length: 100 },
    (_, line) => `if (isset(${line})) { print("Line ${line} ${"x".repeat(60)}"); }`,
  );
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Many rooms", [
      {
        key: "logic:1",
        content: assembleLogic([...lines, "return;"].join("\n"), { dictionary: new Map() }).payload,
      },
      ...Array.from({ length: 150 }, (_, room) => ({
        key: `logic:${room + 100}`,
        content: "return;",
      })),
    ]),
    label: "Many rooms",
    origin: "logic",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await agent.send("Add a sign that answers look at sign", "Current room 1");
  const changes = agent.pending()!.changes();
  assert.deepEqual(changes.map(({ key }) => key).sort(), ["logic:1", "picture:1", "words"]);
  const room = String(changes.find(({ key }) => key === "logic:1")?.content);
  assert.match(room, /said\("look", "sign"\)/);
  assert.match(room, /Line 99 x{60}/);
  session.dispose();
});
function fixture(
  chats?: AgentChats,
  roomGeneration = true,
  admissionGate?: () => Promise<void>,
  initial?: CachedGameData,
  beforeApprove?: () => Promise<void>,
) {
  let savedData: CachedGameData | undefined;
  const projectId = initial?.projectId ?? requireProjectId(`agent-test-${++seq}`);
  const documents = {
    "logic:0": "return;",
    "picture:1": "vis 1\nfill 0,0\nend\n",
    words: '[["look",1]]',
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const session = openProjectSession({
    data: initial ?? {
      projectId,
      title: "Test",
      roomGeneration,
      ...(chats ? { chats } : {}),
      authoredAt: "",
      files: Object.fromEntries(compiled.files()),
      words: [["look", 1]],
      workspace: writeProjectWorkspace(documents),
    },
    lifetime: initial ? "reopened" : "test",
    admission: {
      runToken: initial ? "reopened" : "test",
      async admit() {
        await admissionGate?.();
        return { status: "committed", expected: null, current: null, patchGeneration: 1 };
      },
    },
    async write(request) {
      savedData = {
        ...structuredClone(request.data),
        projectId: request.projectId,
        authoredAt: "",
      };
      return {
        commitId: request.commitId,
        workspaceId: request.workspaceId,
        candidateHash: "a",
        documents: request.documents,
        saved: {
          ...request.expected!,
          generation: request.expected!.generation + 1,
          buildId: request.buildId,
        },
      };
    },
  });
  const sent: string[] = [];
  const resumed: unknown[][] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    ...(beforeApprove ? { beforeApprove } : {}),
    conversation(_config, transcript): UnifiedConversation {
      resumed.push(structuredClone(transcript));
      const history = [...transcript];
      let instruction = "";
      return {
        setAvailableTools() {},
        async sendUserMessage(text) {
          instruction = text;
          sent.push(text);
          history.push({ role: "user", text });
          return {
            text: "Inspecting the project.",
            toolCalls: [{ id: "read", name: "read_project_context", input: {} }],
          };
        },
        appendToolResults(results) {
          history.push({ role: "assistant", text: JSON.stringify(results) });
        },
        async complete(): Promise<LlmTurnResult> {
          if (history.at(-1) && JSON.stringify(history.at(-1)).includes("Profile"))
            return {
              toolCalls: [
                {
                  id: "change",
                  name: "propose_changes",
                  input: {
                    label: "Welcome sign",
                    changes: instruction.includes("notes lesson")
                      ? [{ key: "notes", content: "Keep the tone friendly.\n" }]
                      : [
                          {
                            key: "logic:0",
                            content: instruction.includes("Make a sign")
                              ? 'print("Revised"); return;'
                              : 'print("Welcome"); return;',
                          },
                          { key: "words", content: '[["look",1],["sign",2]]' },
                          { key: "picture:1", content: "vis 4\nfill 0,0\nend\n" },
                        ],
                  },
                },
              ],
            };
          history.push({ role: "assistant", text: "Added a welcome sign." });
          return { text: "Added a welcome sign.", toolCalls: [] };
        },
        getTranscript() {
          return structuredClone(history);
        },
      };
    },
  });
  return { session, agent, sent, resumed, documents, projectId, saved: () => savedData! };
}

for (const outcome of [
  "final text",
  "reply",
  "empty",
  "late empty",
  "offline",
  "cancel",
  "lost after read",
] as const) {
  test(`A follow-up at finish keeps its receipt and the review decision in chat (${outcome})`, async () => {
    const { session, saved } = fixture();
    const proposed = Promise.withResolvers<void>();
    const startFollowup = Promise.withResolvers<void>();
    const replying = Promise.withResolvers<void>();
    const continueReply = Promise.withResolvers<void>();
    const answer = "The sign uses the existing LOOK command.";
    const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
    const lateFollowup =
      outcome === "offline" || outcome === "lost after read" || outcome === "late empty";
    const expectedRequests =
      outcome === "final text" || (lateFollowup && outcome !== "late empty") ? 2 : 3;
    const prompts: string[] = [];
    const toolResults: string[] = [];
    let deliveryAtContinuation: string | undefined;
    let canSteerAtContinuation: boolean | undefined;
    let textOnly: boolean | undefined;
    let resultsBeforeContinuation: string[] | undefined;
    const options = {
      session,
      profileId: "2.936" as const,
      config: () => ({ provider: "stub" as const, model: "stub", apiKey: "" }),
      conversation(): UnifiedConversation {
        return {
          setAvailableTools() {},
          getTranscript: () => [],
          appendToolResults(entries) {
            toolResults.push(
              ...entries.map(({ toolCallId, result }) => `${toolCallId}:${result.success}`),
            );
          },
          async sendUserMessage(text, _images, requestOptions) {
            prompts.push(text);
            if (prompts.length === 1) {
              proposed.resolve();
              await startFollowup.promise;
              return {
                text: "The sign layout is ready.",
                toolCalls: [
                  {
                    id: "sign",
                    name: "propose_changes",
                    input: {
                      label: "Welcome sign",
                      changes: [{ key: "logic:0", content: 'print("Welcome"); return;' }],
                    },
                  },
                  ...(lateFollowup ? [finish] : []),
                ],
              };
            }
            if (prompts.length === 2)
              deliveryAtContinuation = agent
                .current()
                .messages.find((message) => message.delivery)?.delivery;
            if (prompts.length === 2 && outcome === "late empty")
              return { text: "  ", toolCalls: [], stopReason: "end_turn" };
            if (prompts.length === 2 && !lateFollowup)
              return outcome === "final text"
                ? {
                    text: answer,
                    assistantMessages: [{ phase: "final_answer", text: answer }],
                    toolCalls: [finish],
                  }
                : {
                    text: "I’ll check that.",
                    assistantMessages:
                      outcome === "reply" ? [{ text: "I’ll check that.", status: "tool_use" }] : [],
                    toolCalls: [finish],
                  };
            textOnly = requestOptions?.textOnly;
            resultsBeforeContinuation = [...toolResults];
            canSteerAtContinuation = agent.canSteer;
            replying.resolve();
            await continueReply.promise;
            if (outcome === "offline") throw new Error("Connection closed");
            if (outcome === "lost after read")
              return { toolCalls: [{ id: "read", name: "read_project_context", input: {} }] };
            if (outcome === "empty" || outcome === "cancel") return { toolCalls: [] };
            return {
              text: answer,
              assistantMessages: [{ phase: "final_answer", text: answer }],
              toolCalls: [{ id: "late", name: "withdraw_changes", input: {} }],
            };
          },
          async complete() {
            if (outcome === "lost after read") throw new Error("Connection closed");
            return { toolCalls: [] };
          },
        };
      },
    };
    const agent = createWorkspaceAgent(options);
    agent.autoApprove = outcome === "empty" || outcome === "lost after read";
    try {
      const running = agent.send("Add a welcome sign");
      await proposed.promise;
      agent.steer("Which command reads the sign?");
      startFollowup.resolve();
      if (outcome === "cancel") {
        await Promise.race([replying.promise, running]);
        assert.equal(agent.canSteer, false);
        agent.cancel();
        continueReply.resolve();
        await assert.rejects(running, /cancelled/);
        assert.equal(agent.pending(), null);
        assert.equal(session.model.capture().read("logic:0")?.content, "return;");
        return;
      }
      continueReply.resolve();
      await running;
      assert.equal(deliveryAtContinuation, "queued");
      assert.equal(
        agent.current().messages.find((message) => message.delivery)?.delivery,
        outcome === "offline" ? "queued" : "received",
      );
      assert.equal(prompts.length, expectedRequests);
      assert.match(prompts[1]!, /Which command reads the sign/);
      if (outcome !== "final text") {
        assert.equal(canSteerAtContinuation, lateFollowup && outcome !== "late empty");
        assert.equal(textOnly, !lateFollowup || outcome === "late empty" ? true : undefined);
        assert.deepEqual(resultsBeforeContinuation, ["sign:true", "finish:true"]);
      }
      if (outcome === "reply") assert.equal(toolResults.at(-1), "late:false");
      const review = agent.pending()!;
      assert.ok(review);
      assert.equal(session.model.capture().read("logic:0")?.content, "return;");
      if (outcome === "lost after read") assert.equal(toolResults.at(-1), "read:true");
      const reply = agent.current().messages.find((message) => message.id === review.messageId)!;
      assert.doesNotMatch(reply.text, /check that|layout is ready/);
      if (outcome === "reply" || outcome === "final text" || outcome === "late empty")
        assert.ok(reply.text.includes(answer));
      else assert.match(reply.text, /Send a new message/);
      if (outcome === "offline") await agent.reject();
      else await agent.approve();
      await agent.retryChatSave();
      const reopened = fixture(undefined, true, undefined, saved());
      try {
        assert.equal(
          reopened.agent.current().messages.find((message) => message.id === reply.id)?.text,
          reply.text,
        );
        assert.equal(reopened.agent.pending(), null);
        assert.equal(prompts.length, expectedRequests);
        assert.equal(reopened.sent.length, 0);
      } finally {
        reopened.session.dispose();
      }
    } finally {
      startFollowup.resolve();
      continueReply.resolve();
      session.dispose();
    }
  });
}

test("An instruction queued before finish can still revise the candidate", async () => {
  const { session } = fixture();
  const first = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const change = (word: string) => ({
    id: word,
    name: "propose_changes",
    input: { label: word, changes: [{ key: "logic:0", content: `print("${word}"); return;` }] },
  });
  const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
  const prompts: string[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      async sendUserMessage(text, _, options) {
        prompts.push(text);
        if (prompts.length === 1) {
          ready.resolve();
          await first.promise;
          return { toolCalls: [change("Blue"), finish] };
        }
        if (options?.textOnly) return { text: "This proposal still says Blue.", toolCalls: [] };
        return {
          text: "Follow-up answer: The sign now says Green.",
          toolCalls: [change("Green"), { ...finish, id: "final" }],
        };
      },
      async complete() {
        return { toolCalls: [] };
      },
    }),
  });
  try {
    const running = agent.send("Add a sign that says Blue");
    await Promise.race([ready.promise, running]);
    agent.steer("Make it say Green instead");
    first.resolve();
    await running;
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /Make it say Green instead/);
    assert.equal(agent.pending()?.changes()[0]?.content, 'print("Green"); return;');
    assert.match(agent.current().messages.at(-1)!.text, /now says Green/);
  } finally {
    first.resolve();
    session.dispose();
  }
});

for (const mode of ["review", "auto", "before finish"] as const) {
  test(`A late native revision starts from the validated proposal and applies the latest source (${mode})`, async () => {
    const { session } = fixture();
    const first = Promise.withResolvers<void>();
    const blue = 'print("Blue"); return;';
    const green =
      mode === "review"
        ? 'if (said("sign")) { print("Green"); } return;'
        : 'print("Green"); return;';
    const words = '[["look",1],["sign",2]]';
    const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
    const results: { toolCallId: string; result: AgentToolResult }[] = [];
    let requests = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults(entries) {
          results.push(...entries);
        },
        async sendUserMessage() {
          if (++requests === 1) {
            await first.promise;
            return {
              toolCalls: [
                {
                  id: "blue",
                  name: "propose_changes",
                  input: {
                    label: "Blue sign",
                    changes: [
                      { key: "logic:0", content: blue },
                      { key: "words", content: words },
                    ],
                  },
                },
                ...(mode === "before finish" ? [] : [finish]),
              ],
            };
          }
          return {
            text: "Follow-up answer: The sign says Green.",
            toolCalls: [
              ...(mode === "review"
                ? [
                    {
                      id: "read",
                      name: "read_document",
                      input: { key: "logic:0", offset: null, limit: null },
                    },
                  ]
                : []),
              { id: "green", name: "write_logic", input: { room: 0, source: green } },
              { ...finish, id: "revised" },
            ],
          };
        },
        async complete() {
          throw new Error("The revised finish should end the task.");
        },
      }),
    });
    agent.autoApprove = mode !== "review";
    try {
      const running = agent.send("Add a Blue sign that responds to SIGN");
      agent.steer("Make it Green");
      first.resolve();
      await running;
      assert.equal(requests, 2);
      assert.deepEqual(
        results.map(({ toolCallId, result }) => `${toolCallId}:${result.success}`),
        [
          "blue:true",
          ...(mode === "before finish" ? [] : ["finish:true"]),
          ...(mode === "review" ? ["read:true"] : []),
          "green:true",
          "revised:true",
        ],
      );
      if (mode === "review") {
        assert.equal(agent.current().pendingReview?.label, "Revised game edits");
        assert.match(
          results.find((entry) => entry.toolCallId === "read")?.result.message ?? "",
          /print\("Blue"\)/,
        );
        assert.equal(
          agent
            .pending()
            ?.changes()
            .find((change) => change.key === "logic:0")?.content,
          green,
        );
        assert.equal(session.model.capture().read("logic:0")?.content, "return;");
        await agent.approve();
      }
      assert.equal(agent.pending(), null);
      assert.equal(session.model.capture().read("logic:0")?.content, green);
      assert.equal(session.model.capture().read("words")?.content, words);
      assert.equal(session.history.capture().commits.at(-1)?.label, "AI: Revised game edits");
      assert.match(agent.current().messages.at(-1)?.text ?? "", /The sign says Green/);
    } finally {
      first.resolve();
      session.dispose();
    }
  });
}

for (const mode of ["review", "auto"] as const) {
  for (const initialEdit of ["write_notes", "propose_changes", "incomplete LOGIC"] as const) {
    test(`A pre-finish follow-up carries the latest Notes through ${mode} (${initialEdit} first)`, async () => {
      const { session, saved } = fixture();
      const initial = Promise.withResolvers<void>();
      const blue = "The sign is Blue.\n";
      const green = "The sign is Green.\n";
      const picture = "vis 3\nfill 0,0\nend\n";
      const partial = initialEdit === "incomplete LOGIC";
      const callingLogic = { key: "logic:0", content: "call(5); return;" };
      const calledLogic = { key: "logic:5", content: "return;" };
      const notes = (id: string, text: string) => ({
        id,
        name: "write_notes",
        input: { text },
      });
      const proposal = (id: string, content: string) => ({
        id,
        name: "propose_changes",
        input: {
          label: `${id} sign`,
          changes: [{ key: "notes", content }, ...(partial ? [calledLogic] : [])],
        },
      });
      const readNotes = (id: string) => ({
        id,
        name: "read_document",
        input: { key: "notes", offset: null, limit: null },
      });
      const results: Record<string, AgentToolResult> = {};
      let requests = 0;
      const agent = createWorkspaceAgent({
        session,
        profileId: "2.936",
        config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
        conversation: () => ({
          setAvailableTools() {},
          getTranscript: () => [],
          appendToolResults(entries) {
            for (const { toolCallId, result } of entries) results[toolCallId] = result;
          },
          async sendUserMessage() {
            if (++requests === 1) {
              await initial.promise;
              return {
                toolCalls: [
                  { id: "picture", name: "write_picture", input: { room: 1, source: picture } },
                  ...(partial
                    ? [
                        {
                          id: "logic",
                          name: "write_logic",
                          input: { room: 0, source: callingLogic.content },
                        },
                      ]
                    : []),
                  initialEdit === "propose_changes" ? proposal("Blue", blue) : notes("Blue", blue),
                ],
              };
            }
            return {
              text: "Follow-up answer: The Notes now say Green.",
              toolCalls: [
                ...(partial ? [] : [readNotes("before")]),
                initialEdit === "propose_changes"
                  ? notes("Green", green)
                  : proposal("Green", green),
                readNotes("after"),
                { id: "finish", name: "finish", input: { testReasons: [] } },
              ],
            };
          },
          async complete() {
            throw new Error("The revised finish should end the task.");
          },
        }),
      });
      agent.autoApprove = mode === "auto";
      try {
        const running = agent.send("Paint the room and add Notes about a Blue sign");
        agent.steer("Change the Notes to say Green");
        initial.resolve();
        await running;

        assert.equal(requests, 2);
        assert.deepEqual(
          Object.entries(results).map(([id, result]) => [id, result.success]),
          [
            "picture",
            ...(partial ? ["logic", "Blue"] : ["Blue", "before"]),
            "Green",
            "after",
            "finish",
          ].map((id) => [id, true]),
        );
        if (!partial) assert.ok(results["before"]?.message?.endsWith(blue));
        assert.equal(results["after"]?.message?.split("\n").slice(1).join("\n"), green);
        const reply = agent
          .current()
          .messages.find((message) => message.result?.kind === "changes");
        assert.ok(reply?.result?.kind === "changes");
        const changes = [
          ...(partial ? [callingLogic, calledLogic] : []),
          { key: "notes", content: green },
          { key: "picture:1", content: picture },
        ];
        assert.equal(reply.text, "The Notes now say Green.");
        assert.deepEqual(
          reply.result.resources,
          changes.map(({ key }) => key),
        );
        if (mode === "review") {
          const review = agent.pending()!;
          assert.equal(review.messageId, reply.id);
          assert.deepEqual(review.changes(), changes);
          assert.equal(readProjectWorkspace(agent.reviewFor(reply.id)!.candidate)["notes"], green);
          assert.equal(session.model.capture().read("notes"), undefined);
          await agent.approve();
          await session.flush();
        }
        assert.equal(agent.pending(), null);
        assert.equal(
          agent.reviewOutcome(reply.id),
          mode === "auto" ? "Applied automatically" : "Applied",
        );
        assert.equal(
          agent.current().messages.find((message) => message.id === reply.id)?.text,
          reply.text,
        );
        assert.equal(readProjectWorkspace(agent.reviewFor(reply.id)!.candidate)["notes"], green);
        const committed = session.model.capture();
        const savedDocuments = readProjectWorkspace(saved().workspace!);
        for (const { key, content } of changes) {
          assert.equal(committed.read(key)?.content, content);
          assert.equal(savedDocuments[key], content);
        }
        const history = session.history.capture();
        assert.equal(history.commits.length, 2);
        const commit = history.commits.at(-1)!;
        assert.equal(commit.messageId, reply.id);
        if (initialEdit !== "propose_changes") assert.equal(commit.label, "AI: Green sign");
        assert.equal(history.blobs[commit.documents["notes"]!], green);
      } finally {
        initial.resolve();
        session.dispose();
      }
    });
  }
}

test("A pre-finish follow-up can restore a native edit to the committed source", async () => {
  const { session, documents } = fixture();
  const initial = Promise.withResolvers<void>();
  const results: Record<string, AgentToolResult> = {};
  let requests = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults(entries) {
        for (const { toolCallId, result } of entries) results[toolCallId] = result;
      },
      async sendUserMessage() {
        if (++requests === 1) {
          await initial.promise;
          return {
            toolCalls: [
              {
                id: "write",
                name: "write_logic",
                input: { room: 0, source: 'print("Blue"); return;' },
              },
            ],
          };
        }
        return {
          text: "Follow-up answer: The original LOGIC is restored.",
          toolCalls: [
            {
              id: "restore",
              name: "propose_changes",
              input: {
                label: "Restore the original LOGIC",
                changes: [{ key: "logic:0", content: documents["logic:0"] }],
              },
            },
            { id: "finish", name: "finish", input: { testReasons: [] } },
          ],
        };
      },
      async complete() {
        return { toolCalls: [] };
      },
    }),
  });
  try {
    const running = agent.send("Make the sign Blue");
    agent.steer("Keep the original LOGIC");
    initial.resolve();
    await running;
    assert.equal(results["restore"]?.success, true, results["restore"]?.error);
    assert.equal(results["finish"]?.success, true);
    assert.equal(agent.pending(), null);
    assert.equal(session.history.capture().commits.length, 1);
    assert.equal(session.model.capture().read("logic:0")?.content, documents["logic:0"]);
  } finally {
    initial.resolve();
    session.dispose();
  }
});

for (const end of ["disconnect", "refusal", "empty"] as const) {
  test(`A failed late revision preserves the validated proposal for manual review (${end})`, async () => {
    const { session } = fixture();
    const first = Promise.withResolvers<void>();
    const blue = 'print("Blue"); return;';
    const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
    const results: string[] = [];
    let requests = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults(entries) {
          results.push(
            ...entries.map(({ toolCallId, result }) => `${toolCallId}:${result.success}`),
          );
        },
        async sendUserMessage(_text, _images, options) {
          if (++requests === 1) {
            await first.promise;
            return {
              toolCalls: [
                {
                  id: "blue",
                  name: "propose_changes",
                  input: { label: "Blue sign", changes: [{ key: "logic:0", content: blue }] },
                },
                finish,
              ],
            };
          }
          if (options?.textOnly) return { text: "The sign still says Blue.", toolCalls: [] };
          return {
            toolCalls: [
              {
                id: "partial",
                name: "write_picture",
                input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
              },
              {
                id: "bad",
                name: "propose_changes",
                input: {
                  label: "Green sign",
                  changes: [{ key: "logic:0", content: "invalid(); return;" }],
                },
              },
            ],
          };
        },
        async complete() {
          if (end === "refusal")
            throw new LlmRefusalError("The model declined the revision.", {
              input: 0,
              output: 0,
              cachedInput: 0,
              cacheWriteInput: 0,
            });
          if (end === "disconnect") throw new Error("Connection closed");
          return { toolCalls: [], stopReason: "end_turn" };
        },
      }),
    });
    agent.autoApprove = true;
    try {
      const running = agent.send("Add a Blue sign");
      agent.steer("Make it Green and repaint the room");
      first.resolve();
      await running;
      assert.deepEqual(results, ["blue:true", "finish:true", "partial:true", "bad:false"]);
      assert.equal(requests, 2);
      assert.deepEqual(agent.pending()?.changes(), [{ key: "logic:0", content: blue }]);
      assert.equal(session.model.capture().read("logic:0")?.content, "return;");
      const review = agent.pending()!;
      const reply = agent.current().messages.find((message) => message.id === review.messageId)!;
      assert.match(reply.text, /previous changes/i);
      assert.match(reply.text, /follow-up.*unanswered/i);
      assert.doesNotMatch(reply.text, /The sign says Green/);
      assert.equal(agent.current().pendingReview?.label, "Blue sign");
      if (end === "refusal") {
        await agent.reject();
        assert.equal(agent.reviewOutcome(reply.id), "Rejected");
        assert.equal(session.model.capture().read("logic:0")?.content, "return;");
      } else {
        await agent.approve();
        assert.equal(session.model.capture().read("logic:0")?.content, blue);
      }
      assert.equal(agent.pending(), null);
      assert.equal(
        agent.current().messages.find((message) => message.id === reply.id)?.text,
        reply.text,
      );
      assert.equal(requests, 2);
    } finally {
      first.resolve();
      session.dispose();
    }
  });
}

test("A follow-up that passes finish after an earlier failed write requires manual review even in auto-approve", async () => {
  const { session } = fixture();
  const first = Promise.withResolvers<void>();
  const blue = 'print("Blue"); return;';
  const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
  const results: string[] = [];
  let requests = 0;
  let completions = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults(entries) {
        results.push(...entries.map(({ toolCallId, result }) => `${toolCallId}:${result.success}`));
      },
      async sendUserMessage() {
        if (++requests === 1) {
          await first.promise;
          return {
            toolCalls: [
              {
                id: "blue",
                name: "propose_changes",
                input: { label: "Blue sign", changes: [{ key: "logic:0", content: blue }] },
              },
              finish,
            ],
          };
        }
        return {
          toolCalls: [
            {
              id: "partial",
              name: "write_picture",
              input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
            },
            {
              id: "bad",
              name: "propose_changes",
              input: {
                label: "Green sign",
                changes: [{ key: "logic:0", content: "invalid(); return;" }],
              },
            },
          ],
        };
      },
      async complete() {
        if (++completions === 1)
          return {
            text: "Follow-up answer: Room 1 was repainted; logic:0 still says Blue.",
            toolCalls: [{ ...finish, id: "later-finish" }],
          };
        return { toolCalls: [], stopReason: "end_turn" };
      },
    }),
  });
  agent.autoApprove = true;
  try {
    const running = agent.send("Add a Blue sign");
    agent.steer("Make it Green and repaint the room");
    first.resolve();
    await running;
    assert.deepEqual(results, [
      "blue:true",
      "finish:true",
      "partial:true",
      "bad:false",
      "later-finish:true",
    ]);
    // Must stay in manual review rather than silently auto-approving after an error.
    assert.ok(agent.pending(), "proposal held for manual review after failed follow-up tool");
    assert.equal(session.model.capture().read("logic:0")?.content, "return;");
    assert.deepEqual(
      agent
        .pending()
        ?.changes()
        .map(({ key }) => key)
        .sort(),
      ["logic:0", "picture:1"],
    );
  } finally {
    first.resolve();
    session.dispose();
  }
});

for (const mode of ["review", "auto"] as const) {
  for (const scenario of [
    "inspect before finish",
    "lost reply",
    "repair",
    "corrected answer",
    "withdraw and start over",
    "cancel",
    "cancel after answer",
    "cancel at review",
  ] as const) {
    test(`Follow-ups keep the proposal and its answers in sync (${mode}, ${scenario})`, async () => {
      const { session } = fixture();
      const initial = Promise.withResolvers<void>();
      const reading = Promise.withResolvers<void>();
      const next = Promise.withResolvers<void>();
      const blue = 'print("Blue"); return;';
      const green = 'print("Green"); return;';
      const yellow = 'print("Yellow"); return;';
      const earlierAnswer = "The sign stands at the path entrance.";
      const abandonedAnswer = "The sign says Green.";
      const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
      const read = {
        id: "read",
        name: "read_document",
        input: { key: "logic:0", offset: null, limit: null },
      };
      const context = { id: "context", name: "read_project_context", input: {} };
      const badEdit = {
        id: "bad",
        name: "propose_changes",
        input: {
          label: "Green sign",
          changes: [{ key: "logic:0", content: "invalid(); return;" }],
        },
      };
      const results: Record<string, AgentToolResult> = {};
      let requests = 0;
      let completions = 0;
      const agent = createWorkspaceAgent({
        session,
        profileId: "2.936",
        config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
        conversation: () => ({
          setAvailableTools() {},
          getTranscript: () => [],
          appendToolResults(entries) {
            for (const { toolCallId, result } of entries) results[toolCallId] = result;
          },
          async sendUserMessage() {
            if (++requests === 1) {
              await initial.promise;
              return {
                toolCalls: [
                  {
                    id: "blue",
                    name: "propose_changes",
                    input: { label: "Blue sign", changes: [{ key: "logic:0", content: blue }] },
                  },
                  ...(scenario === "inspect before finish" ? [] : [finish]),
                ],
              };
            }
            if (scenario === "inspect before finish") return { toolCalls: [context, read] };
            if (scenario === "lost reply") {
              if (requests === 2) {
                reading.resolve();
                await next.promise;
                return { text: `Follow-up answer: ${earlierAnswer}`, toolCalls: [read] };
              }
              return {
                text: `Follow-up answer: ${abandonedAnswer}`,
                toolCalls: [{ ...read, id: "recheck" }],
              };
            }
            if (scenario === "cancel") {
              return { text: `Follow-up answer: ${abandonedAnswer}`, toolCalls: [read] };
            }
            if (scenario === "cancel after answer" || scenario === "cancel at review") {
              if (requests === 2) {
                if (scenario === "cancel after answer") agent.steer("Which command reads it?");
                return {
                  text: `Follow-up answer: ${abandonedAnswer}`,
                  toolCalls: [
                    { id: "green", name: "write_logic", input: { room: 0, source: green } },
                    { ...finish, id: "green-finish" },
                  ],
                };
              }
              reading.resolve();
              await next.promise;
              return { toolCalls: [] };
            }
            return {
              ...(scenario === "corrected answer"
                ? { text: `Follow-up answer: ${abandonedAnswer}` }
                : {}),
              toolCalls: [
                badEdit,
                {
                  id: "picture",
                  name: "write_picture",
                  input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
                },
              ],
            };
          },
          async complete() {
            completions++;
            if (scenario === "inspect before finish") {
              const source = results["read"]?.message;
              return {
                text: `Follow-up answer: ${source?.split("\n").at(-1)}`,
                toolCalls: [finish],
              };
            }
            if (scenario === "lost reply") {
              if (completions === 1) return { toolCalls: [badEdit] };
              throw new Error("Connection closed");
            }
            if (scenario === "cancel") {
              reading.resolve();
              await next.promise;
              return { toolCalls: [] };
            }
            if (scenario === "corrected answer")
              return completions === 1
                ? {
                    text: "Follow-up answer: The sign says Yellow.",
                    toolCalls: [
                      { id: "yellow", name: "write_logic", input: { room: 0, source: yellow } },
                      { id: "run", name: "run_game_tests", input: { names: null } },
                    ],
                  }
                : { toolCalls: [{ ...finish, id: "corrected" }] };
            if (scenario === "repair") {
              if (completions === 1)
                return {
                  text: `Follow-up answer: ${abandonedAnswer}`,
                  toolCalls: [
                    { id: "repair", name: "write_logic", input: { room: 0, source: green } },
                    { ...read, id: "repaired-source" },
                    { ...finish, id: "repaired" },
                  ],
                };
            }
            if (scenario === "withdraw and start over") {
              if (completions === 1)
                return {
                  text: `Follow-up answer: ${abandonedAnswer}`,
                  toolCalls: [{ id: "discard", name: "withdraw_changes", input: { reason: null } }],
                };
              return {
                text: "Follow-up answer: The sign says Yellow.",
                toolCalls: [
                  {
                    id: "yellow",
                    name: "propose_changes",
                    input: { label: "Yellow sign", changes: [{ key: "logic:0", content: yellow }] },
                  },
                  { ...read, id: "new-source" },
                  {
                    id: "new-native",
                    name: "read_logic",
                    input: { num: 0, offset: null, limit: null },
                  },
                  { ...finish, id: "new-finish" },
                ],
              };
            }
            return { toolCalls: [] };
          },
        }),
      });
      agent.autoApprove = mode === "auto";
      const unsubscribe = agent.subscribe(() => {
        if (scenario === "cancel at review" && agent.pending()) agent.cancel();
      });
      try {
        const running = agent.send("Add a Blue sign");
        agent.steer(
          scenario === "inspect before finish"
            ? "What does the proposed logic say?"
            : scenario === "lost reply"
              ? "Where is the sign?"
              : "Make it Green and repaint the room",
        );
        initial.resolve();
        if (scenario === "lost reply") {
          await Promise.race([reading.promise, running]);
          agent.steer("Make the sign Green");
          next.resolve();
        }
        if (
          scenario === "cancel" ||
          scenario === "cancel after answer" ||
          scenario === "cancel at review"
        ) {
          if (scenario !== "cancel at review") await Promise.race([reading.promise, running]);
          if (scenario === "cancel after answer")
            assert.equal(results["green-finish"]?.success, true);
          if (scenario !== "cancel at review") agent.cancel();
          next.resolve();
          await assert.rejects(running, /cancelled/);
          assert.equal(agent.pending(), null);
          assert.equal(agent.current().pendingReview, undefined);
          assert.equal(session.model.capture().read("logic:0")?.content, "return;");
          assert.ok(
            !agent.current().messages.some((message) => message.text.includes(abandonedAnswer)),
          );
          return;
        }
        await running;
        const reply = agent
          .current()
          .messages.find((message) => message.result?.kind === "changes");
        assert.ok(
          reply?.result?.kind === "changes",
          "the validated proposal reached review or was applied",
        );
        // Any failed mutating tool during a follow-up holds for manual review.
        const manuallyReview =
          scenario === "lost reply" || scenario === "repair" || scenario === "corrected answer";
        const source =
          scenario === "repair"
            ? green
            : scenario === "withdraw and start over" || scenario === "corrected answer"
              ? yellow
              : blue;
        if (mode === "auto" && !manuallyReview) {
          assert.equal(agent.pending(), null);
          assert.equal(session.model.capture().read("logic:0")?.content, source);
        } else {
          assert.equal(
            agent
              .pending()
              ?.changes()
              .find(({ key }) => key === "logic:0")?.content,
            source,
          );
          assert.equal(session.model.capture().read("logic:0")?.content, "return;");
        }
        if (scenario === "inspect before finish") {
          assert.deepEqual(results["context"]?.details?.["pendingProposal"], {
            label: "Blue sign",
            keys: ["logic:0"],
          });
          assert.equal(results["read"]?.success, true);
          assert.equal(reply.text, blue);
        } else if (scenario === "repair") {
          assert.equal(results["repaired"]?.success, true);
          assert.equal(results["repaired-source"]?.message?.split("\n").at(-1), green);
          assert.ok(reply.text.includes(abandonedAnswer));
        } else if (scenario === "corrected answer") {
          assert.equal(results["bad"]?.success, false);
          assert.equal(results["run"]?.success, true, results["run"]?.error);
          assert.equal(results["corrected"]?.success, true, results["corrected"]?.error);
          assert.match(reply.text, /The sign says Yellow/);
          assert.doesNotMatch(reply.text, /The sign says Green/);
        } else if (scenario === "withdraw and start over") {
          assert.equal(results["discard"]?.success, true);
          assert.equal(results["new-source"]?.message?.split("\n").at(-1), yellow);
          assert.equal(results["new-native"]?.details?.["source"], yellow);
          assert.match(reply.text, /The sign says Yellow/);
          assert.ok(!reply.text.includes(abandonedAnswer));
          assert.deepEqual(reply.result.resources, ["logic:0"]);
        } else {
          assert.equal(results["bad"]?.success, false);
          assert.ok(reply.text.includes(earlierAnswer));
          assert.deepEqual(agent.pending()?.changes(), [{ key: "logic:0", content: blue }]);
          assert.match(reply.text, /previous changes/i);
          assert.match(reply.text, /follow-up.*unanswered/i);
          assert.ok(!reply.text.includes(abandonedAnswer));
          assert.equal(agent.current().pendingReview?.label, "Blue sign");
        }
      } finally {
        unsubscribe();
        initial.resolve();
        next.resolve();
        session.dispose();
      }
    });
  }
}

test("A native write supersedes its part of a mixed proposal before steering", async () => {
  const { session } = fixture();
  const initial = Promise.withResolvers<void>();
  const green = 'print("Green"); return;';
  const picture = "vis 2\nfill 0,0\nend\n";
  const results: Record<string, AgentToolResult> = {};
  let requests = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults(entries) {
        for (const { toolCallId, result } of entries) results[toolCallId] = result;
      },
      async sendUserMessage() {
        if (++requests === 1) {
          await initial.promise;
          return {
            toolCalls: [
              {
                id: "proposal",
                name: "propose_changes",
                input: {
                  label: "Sign and scene",
                  changes: [
                    { key: "logic:0", content: 'print("Blue"); return;' },
                    { key: "picture:1", content: picture },
                  ],
                },
              },
              { id: "green", name: "write_logic", input: { room: 0, source: green } },
              { id: "read", name: "read_logic", input: { num: 0, offset: null, limit: null } },
              {
                id: "document",
                name: "read_document",
                input: { key: "logic:0", offset: null, limit: null },
              },
              { id: "finish", name: "finish", input: { testReasons: [] } },
            ],
          };
        }
        return { text: "Follow-up answer: The sign says Green.", toolCalls: [] };
      },
      async complete() {
        return { toolCalls: [] };
      },
    }),
  });
  try {
    const running = agent.send("Add a sign and repaint the room");
    agent.steer("What does the sign say?");
    initial.resolve();
    await running;
    assert.equal(results["proposal"]?.success, true);
    assert.equal(results["green"]?.success, true);
    assert.equal(results["read"]?.details?.["source"], green);
    assert.equal(results["document"]?.message?.split("\n").at(-1), green);
    assert.deepEqual(agent.pending()?.changes(), [
      { key: "logic:0", content: green },
      { key: "picture:1", content: picture },
    ]);
    assert.match(agent.current().messages.at(-1)?.text ?? "", /The sign says Green/);
  } finally {
    initial.resolve();
    session.dispose();
  }
});

test("A second follow-up preserves the first answer through automatic approval", async () => {
  const { session } = fixture();
  const answeringFirst = Promise.withResolvers<void>();
  const secondQueued = Promise.withResolvers<void>();
  const firstAnswer = "The sign stands at the path entrance.";
  const secondAnswer = "LOOK SIGN reads it.";
  const requests: string[] = [];
  const replies: LlmTurnResult[] = [
    { toolCalls: [{ id: "read", name: "read_project_context", input: {} }] },
    {
      text: `I’ll finish the sign.\nFollow-up answer:\n${firstAnswer}`,
      toolCalls: [
        {
          id: "edit",
          name: "propose_changes",
          input: {
            label: "Welcome sign",
            changes: [{ key: "logic:0", content: 'print("Welcome"); return;' }],
          },
        },
      ],
    },
    {
      text: "I’ll check the command.",
      toolCalls: [{ id: "finish", name: "finish", input: { testReasons: [] } }],
    },
    { text: secondAnswer, toolCalls: [] },
  ];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      async sendUserMessage(text) {
        requests.push(text);
        if (requests.length === 2) {
          answeringFirst.resolve();
          await secondQueued.promise;
        }
        return replies[requests.length - 1]!;
      },
      async complete() {
        return { toolCalls: [] };
      },
    }),
  });
  agent.autoApprove = true;
  try {
    const running = agent.send("Add a welcome sign");
    agent.steer("Where will the sign be?");
    await Promise.race([answeringFirst.promise, running]);
    agent.steer("What do I type to read it?");
    secondQueued.resolve();
    await running;
    const messages = agent.current().messages;
    assert.deepEqual(
      messages.filter((message) => message.delivery).map((message) => message.delivery),
      ["received", "received"],
    );
    assert.equal(requests.length, 4);
    assert.equal(agent.pending(), null);
    const result = messages.find((message) => message.result?.kind === "changes")!;
    assert.equal(agent.reviewOutcome(result.id), "Applied automatically");
    assert.equal(result.text, `${firstAnswer}\n\n${secondAnswer}`);
  } finally {
    secondQueued.resolve();
    session.dispose();
  }
});

test("one coordinated review selects resources, records a chat progress entry and undoes all admitted changes", async () => {
  const { session, agent, documents } = fixture();
  await agent.send("Add a welcome sign");
  assert.equal(session.history.capture().commits.length, 1);
  assert.deepEqual(
    agent
      .pending()!
      .changes()
      .map((c) => c.key),
    ["logic:0", "picture:1", "words"],
  );
  const messageId = agent.pending()!.messageId;
  await agent.approve(["logic:0", "picture:1"]);
  assert.equal(agent.reviewOutcome(messageId), "Applied");
  const commit = session.history.capture().commits.at(-1)!;
  assert.equal(commit.author, "agent");
  assert.equal(commit.label, "AI: Welcome sign");
  assert.equal(commit.chatId, agent.current().id);
  assert.ok(commit.messageId);
  assert.equal(session.model.capture().read("words")!.content, documents.words);
  await agent.undoMessage(commit.messageId!);
  assert.equal(session.model.capture().read("logic:0")!.content, documents["logic:0"]);
  assert.equal(session.model.capture().read("picture:1")!.content, documents["picture:1"]);
  session.dispose();
});
test("a committed approval closes review while its chat save is still pending", async () => {
  const { session, agent } = fixture();
  await agent.send("Add a welcome sign");
  const messageId = agent.pending()!.messageId;
  const saveChats = session.saveChats;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let saving!: () => void;
  const started = new Promise<void>((resolve) => (saving = resolve));
  session.saveChats = async (chats) => {
    saving();
    await gate;
    await saveChats(chats);
  };
  let reviewClosed = false;
  const off = agent.subscribe(() => {
    if (agent.pending() === null && agent.reviewOutcome(messageId) === "Applied")
      reviewClosed = true;
  });
  const approval = agent.approve();
  try {
    await started;
    assert.equal(reviewClosed, true, "committed review remains displayed during the chat save");
    assert.equal(agent.busy, true);
  } finally {
    release();
    await approval;
    off();
    session.dispose();
  }
});
test("reject, auto-approve and a line that both changed preserve the manual base", async () => {
  const { session, agent } = fixture();
  await agent.send("Add sign");
  const rejected = agent.pending()!.messageId;
  await agent.reject();
  assert.equal(agent.reviewOutcome(rejected), "Rejected");
  assert.equal(session.history.capture().commits.length, 1);
  agent.autoApprove = true;
  await agent.send("Add sign");
  assert.equal(session.history.capture().commits.length, 2);
  const applied = agent.current().messages.find((message) => message.commit)!;
  assert.equal(agent.reviewOutcome(applied.id), "Applied automatically");
  agent.autoApprove = false;
  await agent.send("Make a sign");
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Typing", [
      { key: "logic:0", content: 'print("Manual"); return;' },
    ]),
    label: "Typing",
    origin: "logic",
    author: "creator",
  });
  // Both changed one line, so nothing goes in before the creator picks a version.
  assert.deepEqual(agent.pending()!.both, ["logic:0"]);
  await assert.rejects(agent.approve(), /You and the Agent both changed a part/);
  assert.equal(session.model.capture().read("logic:0")!.content, 'print("Manual"); return;');
  assert.ok(agent.pending());
  session.dispose();
});
for (const mode of ["review", "auto"] as const) {
  for (const refused of [false, true]) {
    test(
      mode +
        " approval saves creator drafts " +
        (refused
          ? "and holds review on a refused write"
          : "and asks before applying over an edit that clashes"),
      async () => {
        const { session, agent, projectId } = fixture(undefined, true, undefined, undefined, () =>
          session.drafts().flush(),
        );
        const id = projectId;
        draftRecords.set(`lifetime/${id}`, {
          projectId: `lifetime/${id}`,
          epoch: "test",
          deleted: false,
        });
        await session.drafts().ready;
        let typed = false;
        agent.subscribe(() => {
          if (agent.pending() && !typed) {
            typed = true;
            session
              .drafts()
              .stage([{ key: "logic:0", content: 'print("Creator typing"); return;' }]);
          }
        });
        const set = draftRecords.set.bind(draftRecords);
        draftRecords.set = (key, value) => {
          if (refused && typeof key === "string" && key.startsWith("part-drafts/"))
            throw new Error("storage refused");
          return set(key, value);
        };
        try {
          agent.autoApprove = mode === "auto";
          await agent.send("Add sign");
          if (mode === "review") {
            if (refused) await assert.rejects(agent.approve(), /storage refused/);
            else await agent.approve();
          }
          // A refused save of the creator's edit holds the review. So does an unsaved edit that
          // clashes with the Agent's change: Apply asks first, and automatic Apply waits.
          const creator = 'print("Creator typing"); return;';
          const agentCommits = () =>
            session.history.capture().commits.filter((commit) => commit.author === "agent").length;
          assert.equal(Boolean(agent.pending()), true);
          assert.equal(agentCommits(), 0);
          assert.deepEqual(session.drafts().changes(), [{ key: "logic:0", content: creator }]);
          assert.equal(session.model.capture().read("logic:0")!.content, "return;");
          assert.equal(agent.reviewOutcome(agent.pending()!.messageId), undefined);
          if (refused) {
            assert.equal(agent.clash(), undefined);
            return;
          }
          assert.deepEqual(agent.clash()?.keys, ["logic:0"]);
          assert.equal(agent.clash()?.automatic, mode === "auto");
          // Cancel leaves the review and the edit as they were.
          agent.dismissClash();
          assert.equal(agent.clash(), undefined);
          assert.equal(Boolean(agent.pending()), true);
          assert.deepEqual(session.drafts().changes(), [{ key: "logic:0", content: creator }]);
          // Apply asks again, and the other answer applies: both versions are kept for a choice.
          await agent.approve();
          assert.deepEqual(agent.clash()?.keys, ["logic:0"]);
          assert.equal(agentCommits(), 0);
          await agent.approve(undefined, { chooseAfterwards: true });
          assert.equal(agent.pending(), null);
          assert.equal(agentCommits(), 1);
          assert.equal(
            session.model.capture().read("logic:0")!.content,
            'print("Welcome"); return;',
          );
          assert.deepEqual(session.drafts().waiting(), [{ key: "logic:0", content: creator }]);
          assert.deepEqual(session.drafts().changes(), []);
        } finally {
          draftRecords.set = set;
          session.dispose();
        }
      },
    );
  }
}
for (const mode of ["review", "auto"] as const)
  test(`${mode} Apply combines the Agent's change with an unsaved edit elsewhere in the same part`, async () => {
    const { session, agent, projectId } = fixture(undefined, true, undefined, undefined, () =>
      session.drafts().flush(),
    );
    draftRecords.set(`lifetime/${projectId}`, {
      projectId: `lifetime/${projectId}`,
      epoch: "test",
      deleted: false,
    });
    try {
      await session.drafts().ready;
      // The Agent changes the first line of PICTURE 1; the creator added a line further down.
      session.drafts().stage([{ key: "picture:1", content: "vis 1\nfill 0,0\nfill 9,9\nend\n" }]);
      session.drafts().stage([{ key: "notes", content: "Mine\n" }]);
      agent.autoApprove = mode === "auto";
      await agent.send("Add sign");
      if (mode === "review") await agent.approve();
      assert.equal(agent.clash(), undefined);
      assert.equal(agent.pending(), null);
      assert.equal(session.model.capture().read("picture:1")!.content, "vis 4\nfill 0,0\nend\n");
      assert.deepEqual(session.drafts().waiting(), []);
      assert.deepEqual(
        Object.fromEntries(
          session
            .drafts()
            .changes()
            .map(({ key, content }) => [key, content]),
        ),
        { "picture:1": "vis 4\nfill 0,0\nfill 9,9\nend\n", notes: "Mine\n" },
      );
      assert.deepEqual(session.drafts().status().combined, ["picture:1"]);
    } finally {
      session.dispose();
    }
  });
test("an automatic change waits while the creator still has two versions of that part to choose from", async () => {
  const creator = 'print("Mine"); return;';
  const { session, agent, projectId } = fixture();
  draftRecords.set(`lifetime/${projectId}`, {
    projectId: `lifetime/${projectId}`,
    epoch: "test",
    deleted: false,
  });
  try {
    await session.drafts().ready;
    session.drafts().stage([{ key: "logic:0", content: creator }]);
    await agent.send("Add sign");
    await agent.approve(undefined, { chooseAfterwards: true });
    const applied = session.model.capture().read("logic:0")!.content;
    assert.deepEqual(session.drafts().waiting(), [{ key: "logic:0", content: creator }]);

    agent.autoApprove = true;
    const again = 'print("Second sign"); return;';
    const { agent: next } = scriptedAgent(session, [
      change("Another sign", [{ key: "logic:0", content: again }]),
      finishWith(),
    ]);
    await next.send("Change the sign");
    assert.deepEqual(next.clash()?.keys, ["logic:0"]);
    assert.equal(session.model.capture().read("logic:0")!.content, applied);
    assert.deepEqual(session.drafts().waiting(), [{ key: "logic:0", content: creator }]);
    await next.approve(undefined, { chooseAfterwards: true });
    assert.equal(session.model.capture().read("logic:0")!.content, again);
    assert.deepEqual(session.drafts().waiting(), [{ key: "logic:0", content: creator }]);
  } finally {
    session.dispose();
  }
});
test("an edit typed while Apply runs that clashes with it waits beside the game's part", async () => {
  const creator = 'print("Typed during Apply"); return;';
  let typed = false;
  const { session, agent, projectId } = fixture(undefined, true, async () => {
    if (typed) return;
    typed = true;
    session.drafts().stage([{ key: "logic:0", content: creator }]);
  });
  draftRecords.set(`lifetime/${projectId}`, {
    projectId: `lifetime/${projectId}`,
    epoch: "test",
    deleted: false,
  });
  try {
    await session.drafts().ready;
    await agent.send("Add sign");
    await agent.approve();
    assert.equal(typed, true);
    assert.equal(agent.clash(), undefined);
    assert.equal(agent.pending(), null);
    assert.equal(session.model.capture().read("logic:0")!.content, 'print("Welcome"); return;');
    assert.deepEqual(session.drafts().waiting(), [{ key: "logic:0", content: creator }]);
  } finally {
    session.dispose();
  }
});
test("New chat isolates requests, resume retains transcript and background tasks keep the active chat", async () => {
  const { session, agent, resumed } = fixture();
  await agent.send("First secret task");
  const first = agent.current().id;
  agent.newChat();
  await agent.send("Second task");
  assert.deepEqual(resumed[1], []);
  const second = agent.current().id;
  agent.resume(first);
  await agent.send("Continue");
  assert.ok(JSON.stringify(resumed[2]).includes("First secret task"));
  agent.resume(second);
  await agent.background("Built room 3", "Build room 3");
  assert.equal(agent.current().id, second);
  assert.ok(agent.chats().some((chat) => chat.title === "Built room 3" && chat.background));
  session.dispose();
});
test("notes are read by every chat, agent updates are versioned, and Undo on a message takes them back", async () => {
  const { session, agent, sent } = fixture();
  await agent.send("notes lesson");
  await agent.approve();
  const message = agent.current().messages.at(-1)!.id;
  agent.newChat();
  await agent.send("Read notes");
  assert.ok(sent.at(-1)!.includes("Keep the tone friendly."));
  await agent.undoMessage(message);
  assert.equal(session.model.capture().read("notes"), undefined);
  session.dispose();
});
test("legacy transcripts and archived model conversations migrate without losing entries", () => {
  const chats = migrateAgentChats({
    provider: "stub",
    model: "stub",
    transcript: [{ role: "user", text: "Add a welcome sign" }],
    conversationHistory: [
      { provider: "stub", model: "old", transcript: [{ role: "user", text: "Earlier task" }] },
    ],
  });
  assert.equal(chats.chats.length, 2);
  assert.equal(chats.chats[0]!.title, "Add a welcome sign");
  assert.equal(chats.chats[1]!.archived, true);
  assert.equal(chats.chats[0]!.messages[0]!.text, "Add a welcome sign");
  const responses = migrateAgentChats({
    provider: "openai",
    model: "example",
    transcript: [
      { role: "user", content: [{ type: "input_text", text: "Add a welcome sign" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Added a sign." }] },
    ],
  });
  assert.equal(responses.chats[0]!.title, "Add a welcome sign");
  assert.equal(responses.chats[0]!.messages[1]!.text, "Added a sign.");
});

test("model switch continues with a summary handoff and keeps thinking blocks away from the new model", async () => {
  const { session } = fixture();
  let model = "first";
  const offered: unknown[][] = [];
  const requests: string[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "openai", model, apiKey: "" }),
    conversation(_config, transcript) {
      offered.push(transcript);
      const history = [...transcript];
      return {
        setAvailableTools() {},
        async sendUserMessage(text) {
          requests.push(text);
          history.push({ role: "user", content: text });
          if (text.includes("compaction summary pattern"))
            return { text: "Objective: add a sign. Next: revise the wording.", toolCalls: [] };
          history.push(
            { type: "reasoning", summary: [], encrypted_content: "private-thinking" },
            { role: "assistant", content: [{ type: "output_text", text: "Done" }] },
          );
          return { text: "Done", toolCalls: [] };
        },
        appendToolResults() {},
        async complete() {
          return { toolCalls: [] };
        },
        getTranscript() {
          return history;
        },
      };
    },
  });
  await agent.send("Add a sign");
  model = "second";
  await agent.send("Continue");
  assert.ok(requests.some((text) => text.includes("compaction summary pattern")));
  assert.ok(JSON.stringify(offered.at(-1)).includes("Objective: add a sign"));
  assert.ok(!JSON.stringify(offered.at(-1)).includes("private-thinking"));
  assert.ok(agent.current().summary);
  assert.ok(
    agent
      .chats()
      .some(
        (chat) => chat.archived && JSON.stringify(chat.transcript).includes("private-thinking"),
      ),
  );
  session.dispose();
});

test("Gemini handoff and out-of-turn user actions keep the Gemini parts transcript shape", async () => {
  const { session } = fixture();
  let provider: "openai" | "gemini" = "openai";
  let model = "gpt-5.4";
  const offered: { provider: string; transcript: unknown[] }[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider, model, apiKey: "" }),
    conversation(cfg, transcript) {
      offered.push({ provider: cfg.provider, transcript: structuredClone(transcript) });
      if (cfg.provider === "gemini") validateTranscript(transcript, "gemini", true);
      const history = [...transcript];
      let step = 0;
      return {
        setAvailableTools() {},
        async sendUserMessage(text) {
          step++;
          if (cfg.provider === "gemini") history.push({ role: "user", parts: [{ text }] });
          else history.push({ role: "user", content: text });
          if (text.includes("compaction summary pattern"))
            return { text: "Objective: add a sign. Next: add a note.", toolCalls: [] };
          if (cfg.provider === "gemini" && step === 1 && text.includes("Add a note")) {
            history.push({
              role: "model",
              parts: [
                {
                  functionCall: {
                    id: "c1",
                    name: "write_notes",
                    args: { text: "Remember the lighthouse." },
                  },
                },
              ],
            });
            return {
              text: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "write_notes",
                  input: { text: "Remember the lighthouse." },
                },
              ],
            };
          }
          if (cfg.provider === "gemini")
            history.push({ role: "model", parts: [{ text: "Done." }] });
          else
            history.push({ role: "assistant", content: [{ type: "output_text", text: "Done." }] });
          return { text: "Done.", toolCalls: [] };
        },
        appendToolResults(results) {
          if (cfg.provider === "gemini") {
            history.push({
              role: "user",
              parts: results.map((r) => ({
                functionResponse: {
                  id: r.toolCallId,
                  name: "write_notes",
                  response: { success: r.result.success, message: r.result.message },
                },
              })),
            });
          }
        },
        async complete() {
          if (cfg.provider === "gemini")
            history.push({ role: "model", parts: [{ text: "Proposed the note." }] });
          return { text: "Proposed the note.", toolCalls: [] };
        },
        getTranscript() {
          return structuredClone(history);
        },
      };
    },
  });
  await agent.send("Add a sign");
  // Switch from OpenAI to Gemini: handoff must pass Gemini parts-shaped summary.
  provider = "gemini";
  model = "gemini-4-neon";
  await agent.send("Add a note");
  const handoffInitial = offered.find(
    (entry) => entry.provider === "gemini" && entry.transcript.length > 0,
  );
  assert.ok(handoffInitial, "Gemini receives the handoff summary transcript");
  assert.deepEqual(handoffInitial.transcript, [
    { role: "user", parts: [{ text: "Task summary:\nObjective: add a sign. Next: add a note." }] },
  ]);
  // Out-of-turn reject records a Gemini parts-shaped user-action entry that validates on the next turn.
  assert.ok(agent.pending(), "write_notes staged a review");
  await agent.reject();
  const lastEntry = agent.current().transcript.at(-1) as Record<string, unknown>;
  assert.equal(lastEntry["role"], "user");
  assert.ok(Array.isArray(lastEntry["parts"]), "reject action uses Gemini parts shape");
  await agent.send("Try another wording");
  const afterReject = offered.at(-1)!;
  assert.equal(afterReject.provider, "gemini");
  validateTranscript(afterReject.transcript, "gemini", true);
  session.dispose();
});

test("whole-game tools stage Add priority and deduplicated notes in one project commit", async () => {
  const { session } = fixture();
  const picture = '# @item tree "Tree" art\nvis 2\nrect 20,20 30,30\nfill 25,25\n# @end\nend\n';
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Tree", [
      { key: "picture:1", content: picture },
    ]),
    label: "Tree",
    origin: "picture",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "offline-stub", apiKey: "" }),
    conversation() {
      let revision = "";
      let round = 0;
      return {
        setAvailableTools() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              { id: "read", name: "read_picture", input: { num: 1, offset: null, limit: null } },
            ],
          };
        },
        appendToolResults(results) {
          assert.ok(
            results.every((entry) => entry.result.success),
            JSON.stringify(results),
          );
          if (results[0]?.toolCallId === "read")
            revision = String(results[0].result.details?.["revision"]);
        },
        async complete() {
          if (round++ === 0)
            return {
              toolCalls: [
                {
                  id: "depth",
                  name: "add_priority",
                  input: {
                    num: 1,
                    itemId: "tree",
                    expectedRevision: revision,
                    baseY: 30,
                    priorityBase: null,
                  },
                },
                {
                  id: "notes",
                  name: "write_notes",
                  input: { text: "Keep the tone friendly.\nKeep the tone friendly." },
                },
              ],
            };
          return { text: "Added priority.", toolCalls: [] };
        },
        getTranscript() {
          return [];
        },
      };
    },
  });
  await agent.send("Add priority to the tree");
  assert.deepEqual(
    agent
      .pending()!
      .changes()
      .map((change) => change.key),
    ["notes", "picture:1"],
  );
  await agent.approve();
  const source = session.model.capture().read("picture:1")!.content;
  assert.equal(typeof source, "string");
  assert.ok(String(source).includes("# @depth base=30"));
  assert.equal(session.model.capture().read("notes")!.content, "Keep the tone friendly.\n");
  await session.undo();
  assert.equal(session.model.capture().read("picture:1")!.content, picture);
  assert.equal(session.model.capture().read("notes"), undefined);
  session.dispose();
});

test("review belongs to its task chat when switching chats", async () => {
  const { session, agent } = fixture();
  await agent.send("Add sign");
  const first = agent.current().id;
  const pending = agent.pending();
  agent.newChat();
  assert.equal(agent.pending(), null);
  agent.resume(first);
  assert.equal(agent.pending(), pending);
  session.dispose();
});

test("auto-approve admits each proposal before the next tool round", async () => {
  const { session } = fixture();
  let round = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation() {
      return {
        setAvailableTools() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "first",
                name: "propose_changes",
                input: {
                  label: "First",
                  changes: [{ key: "logic:0", content: 'print("First"); return;' }],
                },
              },
            ],
          };
        },
        appendToolResults(results) {
          assert.ok(
            results.every((entry) => entry.result.success),
            JSON.stringify(results),
          );
        },
        async complete() {
          assert.equal(session.history.capture().commits.length, round + 2);
          if (round++ === 0)
            return {
              toolCalls: [
                {
                  id: "second",
                  name: "propose_changes",
                  input: {
                    label: "Second",
                    changes: [{ key: "picture:1", content: "vis 5\nfill 0,0\nend\n" }],
                  },
                },
              ],
            };
          return { text: "Finished.", toolCalls: [] };
        },
        getTranscript() {
          return [];
        },
      };
    },
  });
  agent.autoApprove = true;
  await agent.send("Two changes");
  assert.equal(session.history.capture().commits.length, 3);
  assert.equal(agent.current().messages.filter((message) => message.commit).length, 2);
  assert.equal(session.model.capture().read("logic:0")!.content, 'print("First"); return;');
  session.dispose();
});

test("native resource tools and document proposals share one coordinated review", async () => {
  const { session } = fixture();
  let round = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation() {
      return {
        setAvailableTools() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              { id: "notes", name: "write_notes", input: { text: "Friendly tone." } },
              { id: "read", name: "read_picture", input: { num: 1, offset: null, limit: null } },
            ],
          };
        },
        appendToolResults(results) {
          assert.ok(
            results.every((entry) => entry.result.success),
            JSON.stringify(results),
          );
        },
        async complete() {
          if (round++ === 0)
            return {
              toolCalls: [
                {
                  id: "pic",
                  name: "write_picture",
                  input: { room: 1, source: "vis 6\nfill 0,0\nend\n" },
                },
              ],
            };
          if (round === 2)
            return {
              toolCalls: [
                {
                  id: "logic",
                  name: "propose_changes",
                  input: {
                    label: "Together",
                    changes: [{ key: "logic:0", content: 'print("Together"); return;' }],
                  },
                },
              ],
            };
          return { toolCalls: [] };
        },
        getTranscript() {
          return [];
        },
      };
    },
  });
  await agent.send("Change picture and logic");
  assert.deepEqual(
    agent
      .pending()!
      .changes()
      .map((change) => change.key),
    ["logic:0", "notes", "picture:1"],
  );
  session.dispose();
});

test("new words and inventory objects come with the Agent's change and reach the game", async () => {
  const { session } = fixture();
  const turns: LlmTurnResult[] = [
    {
      toolCalls: [
        { id: "words", name: "write_words", input: { words: ["sparkle"], groups: null } },
        {
          id: "objects",
          name: "write_objects",
          input: { objects: [{ name: "Crystal", startingRoom: 255 }] },
        },
      ],
    },
    { text: "You have a crystal.", toolCalls: [] },
  ];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults(results) {
        assert.ok(
          results.every(({ result }) => result.success),
          JSON.stringify(results),
        );
      },
      sendUserMessage: async () => turns.shift()!,
      complete: async () => turns.shift()!,
    }),
  });
  try {
    await agent.send("Give me a crystal and the word sparkle");
    await agent.approve();
    const files = session.model.capture().lastAdmissibleBuild!.files();
    assert.ok(parseWordsTok(files.get("WORDS.TOK")!).some(({ word }) => word === "sparkle"));
    assert.ok(
      readInventoryObjects(files.get("OBJECT"), PROFILES["2.936"]!).some(
        ({ name }) => name === "Crystal",
      ),
    );
  } finally {
    session.dispose();
  }
});

test("background authoring hydrates current project documents before staging a room", async () => {
  const { session } = fixture();
  const { AgentSession } = await import("../src/agent/agentSession.ts");
  const { refreshProjectAgent, submitAgentState } = await import("../src/agent/projectTurn.ts");
  const author = new AgentSession({ provider: "stub", model: "stub", apiKey: "" }, () => {});
  await author.startGenesis("A garden");
  const { readProjectDocuments } = await import("../../src/authoring/projectDocuments.ts");
  const documents = readProjectDocuments({
    files: Object.fromEntries(author.state.getFiles()),
    profileId: "2.936",
  }).documents;
  await session.submit({
    proposal: session.model.propose(
      session.model.capture(),
      "Seed",
      Object.entries(documents).map(([key, content]) => ({ key, content })),
    ),
    label: "Seed",
    author: "creator",
    origin: "logic",
  });
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Typed", [
      { key: "logic:0", content: 'print("Creator text"); return;' },
    ]),
    label: "Typed",
    author: "creator",
    origin: "logic",
  });
  const base = refreshProjectAgent(session, author.state, "2.936");
  await author.handle({ op: "room", context: { room: 2, from: 1 } });
  await submitAgentState({
    session,
    base,
    state: author.state,
    profileId: "2.936",
    label: "Built room 2",
    chatId: "background",
    messageId: "result",
  });
  assert.equal(session.model.capture().read("logic:0")!.content, 'print("Creator text"); return;');
  assert.ok(session.model.capture().read("logic:2"));
  assert.equal(session.history.capture().commits.at(-1)!.chatId, "background");
  session.dispose();
});

/** An agent whose turns are scripted calls; returns each call's result as the model sees it. */
function scriptedAgent(
  session: ReturnType<typeof fixture>["session"],
  steps: readonly (
    | { name: string; input: Record<string, unknown> }
    | ((last: AgentToolResult) => { name: string; input: Record<string, unknown> })
  )[],
  closing = "Done.",
) {
  const results: AgentToolResult[] = [];
  const next = (): LlmTurnResult => {
    const step = steps[results.length];
    if (!step) return { text: closing, toolCalls: [] };
    const call = typeof step === "function" ? step(results.at(-1)!) : step;
    return { toolCalls: [{ id: `call-${results.length}`, ...call }] };
  };
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      sendUserMessage: async () => next(),
      appendToolResults(entries) {
        results.push(...entries.map((entry) => entry.result));
      },
      complete: async () => next(),
      getTranscript: () => [],
    }),
  });
  return { agent, results };
}

test("the chat agent repairs the arguments that the game builder repairs", async () => {
  const { session } = fixture();
  const { agent, results } = scriptedAgent(session, [
    // A stray room name and omitted optional fields.
    {
      name: "update_plan",
      input: {
        rooms: [{ num: 1, name: "Gate", title: "Garden gate", description: "", exits: [] }],
        facts: [],
        quests: [],
      },
    },
    { name: "read_picture", input: { num: 1 } },
  ]);
  await agent.send("Plan a garden");
  assert.deepEqual(
    results.map(({ success, error }) => ({ success, error })),
    [
      { success: true, error: undefined },
      { success: true, error: undefined },
    ],
  );
  session.dispose();
});

for (const [part, call, mistake] of [
  [
    "picture",
    { name: "write_picture", input: { room: 1, source: "vis 99\nfill 0,0\nend" } },
    /^The agent stopped after this error: Picture 1 was not updated: line 1: vis: expected colour .*got '99'/,
  ],
  [
    "LOGIC",
    {
      name: "write_logic",
      input: { room: 1, source: 'if (said("pick")) { sparkle(1); }\nreturn;' },
    },
    /^The agent stopped after this error: Assembler error in logic 1\. Line 1: The word 'pick' is not in the dictionary\. Add it to WORDS\. Ask again, /,
  ],
] as const)
  test(`a task that ends on a refused ${part} tells the creator the mistake`, async () => {
    const { session } = fixture();
    const { agent } = scriptedAgent(session, [call], "");
    await agent.send("Change the garden");
    assert.match(agent.current().messages.at(-1)!.text, mistake);
    session.dispose();
  });

for (const mode of ["Create", "Ask"] as const)
  test(`${mode} sends the model a short answer and keeps the full one for read_diagnostic`, async () => {
    const { session } = fixture();
    const wide = compileViewSource(
      `view\ncel a 150 80 0\n${"1".repeat(150).concat("\n").repeat(80)}endcel\nloop 0 a\nendview`,
    );
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Seed", [
        { key: "view:1", content: buildView(wide) },
      ]),
      label: "Seed",
      author: "creator",
      origin: "logic",
    });
    const { agent, results } = scriptedAgent(session, [
      { name: "read_view", input: { num: 1, cels: null, rows: true } },
      (last) => ({
        name: "read_diagnostic",
        input: { id: last.details?.["diagnosticId"], fields: ["rows"], offset: null, limit: null },
      }),
    ]);
    if (mode === "Ask") await agent.ask("What does view 1 show?");
    else await agent.send("Look at view 1");
    assert.ok((results[0]?.details?.["truncatedFields"] as string[]).includes("rows"));
    assert.equal(results[1]?.success, true, results[1]?.error ?? "");
    assert.equal(results[1]?.message?.match(/1{150}/g)?.length, 80);
    session.dispose();
  });

test("Ask continues the current task chat with read-only tools and game notes", async () => {
  const { session } = fixture();
  let allowed: readonly string[] = [];
  let prompt = "";
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Notes", [
      { key: "notes", content: "Friendly hints." },
    ]),
    label: "Notes",
    author: "creator",
    origin: "logic",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation() {
      return {
        setAvailableTools(names) {
          allowed = names ?? [];
        },
        async sendUserMessage(text) {
          prompt = text;
          return { text: "Try looking around.", toolCalls: [] };
        },
        appendToolResults() {},
        async complete() {
          return { toolCalls: [] };
        },
        getTranscript() {
          return [{ role: "user", text: prompt }];
        },
      };
    },
  });
  const first = agent.current().id;
  assert.equal(
    await agent.ask("Where next?", "Room 1\nReturn concise hints."),
    "Try looking around.",
  );
  assert.equal(agent.current().id, first);
  assert.deepEqual(agent.current().messages[0], {
    id: agent.current().messages[0]!.id,
    request: agent.current().messages[0]!.request,
    role: "user",
    text: "Where next?",
    context: "Room 1\nReturn concise hints.",
  });
  assert.ok(prompt.includes("Friendly hints."));
  assert.ok(
    !allowed.includes("propose_changes") &&
      !allowed.includes("write_notes") &&
      allowed.includes("read_room"),
  );
  session.dispose();
});

test("Ask stores a formatted reply with raw context and keeps ordinary follow-ups readable", async () => {
  const { session } = fixture();
  const raw = '{"synonyms":["inspect"]}';
  let reply = raw;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation() {
      return {
        setAvailableTools() {},
        async sendUserMessage() {
          return { text: reply, toolCalls: [] };
        },
        appendToolResults() {},
        async complete() {
          return { toolCalls: [] };
        },
        getTranscript() {
          return [{ role: "assistant", text: reply }];
        },
      };
    },
  });
  assert.equal(
    await agent.ask("Suggest words for look", "WORDS", (text) =>
      wordsTaskReply(text, { kind: "suggest", group: 100, words: ["look"] }),
    ),
    "Suggested inspect",
  );
  const message = agent.current().messages.at(-1)!;
  assert.deepEqual(message, {
    id: message.id,
    taskId: agent.current().messages[0]!.request!.id,
    spend: { amount: 0, budget: 5, priceKnown: false, incomplete: false },
    role: "assistant",
    text: "Suggested inspect",
    context: raw,
  });
  assert.deepEqual(session.chats().chats[0]!.messages.at(-1), message);
  assert.deepEqual(agent.current().transcript, [{ role: "assistant", text: raw }]);
  assert.deepEqual(agent.progress, ["Suggested inspect"]);
  reply = "Try looking around.";
  await agent.ask("Where next?");
  assert.equal(agent.current().messages.at(-1)!.text, reply);
  assert.equal(agent.current().messages.at(-1)!.context, undefined);
  session.dispose();
});

test("approval keeps its progress entry when project observers refresh the review", async () => {
  const { session, agent } = fixture();
  await agent.send("Add sign");
  let refreshed = false;
  const off = agent.subscribe(() => {
    if (!refreshed && session.history.capture().commits.length === 2) {
      refreshed = true;
      agent.reject();
    }
  });
  await agent.approve();
  assert.ok(
    agent.current().messages.some((message) => message.commit === session.history.capture().cursor),
  );
  off();
  session.dispose();
});

test("Genesis records the created game as an agent History entry tied to its first chat", () => {
  const { session } = fixture({
    format: "monotio.agi.chats",
    version: 1,
    active: "genesis",
    chats: [
      {
        id: "genesis",
        title: "Created Test",
        provider: "stub",
        model: "stub",
        transcript: [],
        messages: [{ id: "created", role: "assistant", text: "Created Test" }],
      },
    ],
  });
  const first = session.history.capture().commits[0]!;
  assert.equal(first.author, "agent");
  assert.equal(first.label, "AI: Created Test");
  assert.equal(first.chatId, "genesis");
  assert.equal(first.messageId, "created");
  session.dispose();
});

test("imported projects require complete room references before offering an agent proposal", async () => {
  const { session } = fixture(undefined, false);
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation() {
      return {
        setAvailableTools() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "missing",
                name: "propose_changes",
                input: {
                  label: "Missing room",
                  changes: [{ key: "logic:0", content: "new.room(3); return;" }],
                },
              },
            ],
          };
        },
        appendToolResults(results) {
          assert.equal(results[0]!.result.success, false);
        },
        async complete() {
          return { text: "Room 3 needs resources.", toolCalls: [] };
        },
        getTranscript() {
          return [];
        },
      };
    },
  });
  await agent.send("Add an exit");
  assert.equal(agent.pending(), null);
  assert.equal(session.history.capture().commits.length, 1);
  session.dispose();
});

test("settings, recordings and successive plan edits retain the owned writer and editor documents", async () => {
  let holding = false;
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const admission = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { session } = fixture(undefined, true, async () => {
    if (holding) {
      entered();
      await blocked;
    }
  });
  const files = Object.fromEntries(session.model.capture().lastAdmissibleBuild!.files());
  const game: BootedGame = {
    installed: false,
    projectId: requireProjectId("settings-project"),
    title: "Test",
    revision: session.model.capture().lastAdmissibleBuild!.identity.revision,
    files,
    words: [["look", 1]],
  };
  const logs: string[] = [];
  const state = {
    phase: "running" as const,
    powerUp: {
      mode: "remix" as const,
      messages: [],
      open: false,
      needsConfig: false,
      busy: false,
      feedStart: 0,
      reply: "",
      room: 1,
      error: "",
    },
    agentTask: null,
    agentLog: [],
    profile: "2.936",
  };
  const config = { provider: "stub" as const, model: "first", apiKey: "" };
  const controller = useAuthoringController({
    state,
    getProjectSession: () => session,
    getWorker: () => null,
    query: async () => assert.fail("Settings need no worker query"),
    logAgent: (_kind, text) => logs.push(text),
    readFrames: async () => [],
    pauseEngine: () => {},
    resumeEngine: () => {},
    getBootedGame: () => game,
    setBootedGame: () => {},
    flushAutosave: async () => {},
    getAutosaveWrite: async () => true,
    clearAutosave: () => {},
  });
  controller.setSession(AgentSession.fromAuthoredData(config, () => {}, files, game.words));
  const proposal = session.model.propose(session.model.capture(), "Typing", [
    { key: "logic:0", content: 'print("Current typing"); return;' },
  ]);
  await session.submit({ proposal, label: "Typing", origin: "logic", author: "creator" });
  await controller.updateAiConfig({ ...config, model: "second" });
  assert.deepEqual(
    logs,
    [],
    "settings must use the owned writer instead of a parallel storage write",
  );
  assert.equal(state.powerUp.error, "");
  assert.equal(
    session.model.capture().read("logic:0")!.content,
    'print("Current typing"); return;',
  );
  const author = controller.getSession()!;
  const { saveTests } = await import("../src/authoring/saveTests.ts");
  const edited = await saveTests(session, {
    kind: "text",
    text: '{"format":"monotio.agi.tests.v1","tests":[]}',
  });
  const tests = edited.payload;
  assert.equal(session.model.capture().read("tests")!.content, new TextDecoder().decode(tests));
  assert.equal(session.history.capture().commits.at(-1)!.label, "Tests");
  const exported = controller.assembleExportData(
    {
      projectId: game.projectId!,
      title: game.title,
      authoredAt: "",
      files,
      words: game.words,
    },
    game,
    author,
    files,
  );
  assert.deepEqual(exported.files["TESTS.JSON"], tests);
  holding = true;
  const plan = (edit: (rooms: ReturnType<typeof projectPlan>["rooms"]) => void) =>
    session.editPlan("Updated plan", (current) => {
      const next = projectPlan(current);
      edit(next.rooms);
      return JSON.stringify(next);
    });
  const room = (description: string) => ({ title: "The Gallery", description, exits: {} });
  const nameSaved = plan((rooms) => void (rooms["2"] = room("A long hall with a locked door.")));
  // The plan is no part of the running game, so a busy game does not hold it up.
  await Promise.race([
    nameSaved,
    admission.then(() => assert.fail("A plan edit asked the running game")),
  ]);
  await plan((rooms) => void (rooms["2"]!.description = "A long gallery of portraits."));
  release();
  await session.flush();
  const world = JSON.parse(String(session.model.capture().read("world")!.content));
  assert.equal(world.rooms["2"]?.title, "The Gallery");
  assert.equal(world.rooms["2"]?.description, "A long gallery of portraits.");
  assert.equal(session.saveStatus().state, "saved");
  assert.equal(
    session.model.capture().read("logic:0")!.content,
    'print("Current typing"); return;',
  );
  session.dispose();
});

test("resuming a background task uses the current Review mode for a user follow-up", async () => {
  const { session, agent } = fixture();
  await agent.background("Built room 3", "Build room 3");
  const task = agent.chats().find((chat) => chat.background)!;
  const before = session.history.capture().commits.length;
  agent.resume(task.id);
  await agent.send("notes lesson");
  assert.equal(agent.autoApprove, false);
  assert.ok(agent.pending(), "a resumed background entry follows the user's Review mode");
  assert.equal(session.history.capture().commits.length, before);
  assert.equal(session.model.capture().read("notes"), undefined);
  await agent.approve();
  assert.equal(session.history.capture().commits.length, before + 1);
  session.dispose();
});

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} cancellation in the tool notification prevents auto-approval`, async (t) => {
    const { session } = fixture();
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          providerSse(
            provider,
            provider === "openai"
              ? {
                  id: "r",
                  output: [
                    {
                      type: "function_call",
                      call_id: "n",
                      name: "write_notes",
                      arguments: JSON.stringify({ text: "Cancelled notes" }),
                    },
                    {
                      type: "function_call",
                      call_id: "p",
                      name: "propose_changes",
                      arguments: JSON.stringify({
                        label: "Cancelled",
                        changes: [{ key: "notes", content: "Cancelled notes" }],
                      }),
                    },
                  ],
                  usage: { input_tokens: 1, output_tokens: 1 },
                }
              : {
                  id: "r",
                  type: "message",
                  role: "assistant",
                  stop_reason: "tool_use",
                  content: [
                    {
                      type: "tool_use",
                      id: "n",
                      name: "write_notes",
                      input: { text: "Cancelled notes" },
                    },
                    {
                      type: "tool_use",
                      id: "p",
                      name: "propose_changes",
                      input: {
                        label: "Cancelled",
                        changes: [{ key: "notes", content: "Cancelled notes" }],
                      },
                    },
                  ],
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
          ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({
        provider,
        model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
        apiKey: "offline",
      }),
    });
    agent.autoApprove = true;
    agent.subscribe(() => {
      if (agent.progress.at(-1) === "Propose changes") agent.cancel();
    });
    await assert.rejects(agent.send("Change notes"), /cancel/i);
    assert.equal(session.model.capture().read("notes"), undefined);
    assert.equal(session.history.capture().commits.length, 1);
    assert.equal(agent.pending(), null);
    session.dispose();
  });
}

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} workspace charges production adapter usage exactly once`, async (t) => {
    const { session } = fixture();
    const model = provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5";
    let spent = 0;
    const usage = t.mock.method(AgentRun.prototype, "recordStreamUsage");
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          providerSse(
            provider,
            provider === "openai"
              ? {
                  id: "r",
                  output: [
                    {
                      type: "message",
                      role: "assistant",
                      content: [{ type: "output_text", text: "Done." }],
                    },
                  ],
                  usage: { input_tokens: 1000, output_tokens: 100 },
                }
              : {
                  id: "r",
                  type: "message",
                  role: "assistant",
                  content: [{ type: "text", text: "Done." }],
                  usage: { input_tokens: 1000, output_tokens: 100 },
                },
          ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider, model, apiKey: "offline" }),
    });
    agent.subscribe(() => {
      spent = Math.max(spent, agent.task?.spent ?? 0);
    });
    await agent.send("Describe the project");
    const rate = MODEL_CAPABILITIES[model]!.price!;
    assert.equal(usage.mock.callCount(), provider === "anthropic" ? 2 : 1);
    assert.equal(spent, (1000 * rate.input + 100 * rate.output) / 1e6);
    session.dispose();
  });
}

for (const provider of ["openai", "anthropic"] as const) {
  function reply(content: { name: string; input: Record<string, unknown> } | string) {
    return providerSse(
      provider,
      provider === "openai"
        ? {
            id: "r",
            output:
              typeof content === "string"
                ? [
                    {
                      type: "message",
                      role: "assistant",
                      content: [{ type: "output_text", text: content }],
                    },
                  ]
                : [
                    {
                      type: "function_call",
                      call_id: "p",
                      name: content.name,
                      arguments: JSON.stringify(content.input),
                    },
                  ],
          }
        : {
            id: "r",
            role: "assistant",
            type: "message",
            stop_reason: typeof content === "string" ? "end_turn" : "tool_use",
            content:
              typeof content === "string"
                ? [{ type: "text", text: content }]
                : [{ type: "tool_use", id: "p", name: content.name, input: content.input }],
          },
    );
  }
  function settings() {
    return {
      provider,
      model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
      apiKey: "offline",
    };
  }
  test(`${provider} dropped response keeps the staged notes, and Discard records what it dropped`, async (t) => {
    const { session } = fixture();
    let requests = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          ++requests === 1 ? reply({ name: "write_notes", input: { text: "Staged lesson" } }) : "",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const agent = createWorkspaceAgent({ session, profileId: "2.936", config: settings });
    await assert.rejects(agent.send("Write notes"), /was cut off/);
    assert.equal(agent.task?.status, "paused");
    assert.deepEqual(actions(agent.current().transcript), []);
    await agent.cancel();
    const text = JSON.stringify(agent.current().transcript);
    assert.match(text, /monotio.agi.user-action/);
    assert.match(text, /interruption/);
    assert.match(text, /discarded/);
    assert.equal(session.model.capture().read("notes"), undefined);
    assert.equal(agent.pending(), null);
    session.dispose();
  });
  test(`${provider} pending review survives reconstruction and decisions reach replay`, async (t) => {
    let { session, saved } = fixture();
    let requests = 0;
    const bodies: Record<string, unknown>[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(
        reply(
          ++requests === 1
            ? {
                name: "propose_changes",
                input: { label: "Notes", changes: [{ key: "notes", content: "Lesson" }] },
              }
            : "Ready.",
        ),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const options = { session, profileId: "2.936" as const, config: settings };
    const first = createWorkspaceAgent(options);
    await first.send("Write a lesson");
    await session.flush();
    const stored = saved();
    const archived = await readGameZip(await buildProjectZip(stored));
    assert.deepEqual(archived.project?.chats, stored.chats);
    session = fixture(undefined, true, undefined, stored).session;
    const reopened = createWorkspaceAgent({ ...options, session });
    assert.ok(reopened.pending(), "pending proposal must reopen");
    assert.equal(reopened.pending()!.problem, undefined);
    assert.ok(
      reopened.pending()!.proposal.base.lastAdmissibleBuild,
      "review previews need their saved base image",
    );
    assert.equal(reopened.current().pendingReview?.baseRevision, 0);
    await reopened.approve(["notes"]);
    assert.equal(reopened.current().pendingReview, undefined);
    assert.match(JSON.stringify(reopened.current().transcript), /approve/);
    const message = reopened.current().messages.find((entry) => entry.commit)!;
    await reopened.undoMessage(message.id);
    await reopened.redoMessage(message.id);
    await reopened.send("What changed?");
    assert.match(JSON.stringify(bodies.at(-1)), /monotio.agi.user-action/);
    assert.match(JSON.stringify(bodies.at(-1)), /undo/);
    assert.match(JSON.stringify(bodies.at(-1)), /restore/);
    session.dispose();
  });
  test(`${provider} restored pending review asks about the Notes that both wrote and rejection is saved`, async (t) => {
    const { session } = fixture();
    let requests = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          reply(
            ++requests === 1
              ? {
                  name: "propose_changes",
                  input: { label: "Notes", changes: [{ key: "notes", content: "Lesson" }] },
                }
              : "Ready.",
          ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const options = { session, profileId: "2.936" as const, config: settings };
    const agent = createWorkspaceAgent(options);
    await agent.send("Write a lesson");
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Typing", [
        { key: "notes", content: "Human lesson" },
      ]),
      label: "Typing",
      origin: "logic",
      author: "creator",
    });
    const reopened = createWorkspaceAgent(options);
    assert.ok(reopened.pending());
    // Both wrote the Notes, so the creator picks a version or rejects the change.
    assert.deepEqual(reopened.pending()!.both, ["notes"]);
    await assert.rejects(reopened.approve(), /You and the Agent both changed a part/);
    await reopened.reject();
    assert.equal(session.model.capture().read("notes")!.content, "Human lesson");
    const again = createWorkspaceAgent(options);
    assert.equal(again.pending(), null);
    assert.match(JSON.stringify(again.current().transcript), /reject/);
    session.dispose();
  });
}

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} chat session identity stays stable across turns and reconstruction`, async (t) => {
    const { session } = fixture();
    const bodies: Record<string, unknown>[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(
        providerSse(
          provider,
          provider === "openai"
            ? {
                id: `r${bodies.length}`,
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Done" }],
                  },
                ],
              }
            : {
                id: `r${bodies.length}`,
                role: "assistant",
                type: "message",
                content: [{ type: "text", text: "Done" }],
              },
        ),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const options = {
      session,
      profileId: "2.936" as const,
      config: () => ({
        provider,
        model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
        apiKey: "offline",
      }),
    };
    const first = createWorkspaceAgent(options);
    await first.send("Hello");
    await first.send("Continue");
    const resumed = createWorkspaceAgent(options);
    await resumed.send("Continue again");
    const keys = bodies.map((body) =>
      provider === "openai"
        ? body["prompt_cache_key"]
        : (body["metadata"] as { user_id?: string } | undefined)?.user_id,
    );
    assert.ok(keys[0]);
    assert.deepEqual(keys, [keys[0], keys[0], keys[0]]);
    assert.ok(resumed.current().sessionId);
    resumed.newChat();
    await resumed.send("Another task");
    const last = bodies.at(-1)!;
    assert.notEqual(
      provider === "openai"
        ? last["prompt_cache_key"]
        : (last["metadata"] as { user_id: string }).user_id,
      keys[0],
    );
    session.dispose();
  });
}

test("workspace presents commentary separately and stores the final answer", async (t) => {
  const { session } = fixture();
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        providerSse("openai", {
          id: "r",
          output: [
            {
              type: "message",
              id: "c",
              role: "assistant",
              phase: "commentary",
              content: [{ type: "output_text", text: "Checking." }],
            },
            {
              type: "message",
              id: "f",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: "Done." }],
            },
          ],
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "openai", model: "gpt-6-sol", apiKey: "offline" }),
  });
  await agent.send("Inspect");
  assert.deepEqual(agent.progress, ["Checking.", "Done."]);
  assert.equal(agent.current().messages.at(-1)?.text, "Done.");
  session.dispose();
});

function actions(transcript: unknown[]): Record<string, unknown>[] {
  return transcript.flatMap((item) => {
    const record = item as Record<string, unknown>;
    const text = record["text"] ?? record["content"];
    if (
      record["role"] !== "user" ||
      typeof text !== "string" ||
      !text.startsWith('{"format":"monotio.agi.user-action"')
    )
      return [];
    return [JSON.parse(text) as Record<string, unknown>];
  });
}
for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} interruption distinguishes applied commits from discarded later staging`, async (t) => {
    const { session } = fixture();
    let requests = 0;
    t.mock.method(globalThis, "fetch", async () => {
      const step = ++requests;
      const name = step === 1 ? "propose_changes" : "write_notes";
      const input =
        step === 1
          ? { label: "Kept", changes: [{ key: "notes", content: "Kept" }] }
          : { text: "Discarded" };
      return new Response(
        step > 2
          ? ""
          : providerSse(
              provider,
              provider === "openai"
                ? {
                    id: `r${step}`,
                    output: [
                      {
                        type: "function_call",
                        call_id: `p${step}`,
                        name,
                        arguments: JSON.stringify(input),
                      },
                    ],
                  }
                : {
                    id: `r${step}`,
                    role: "assistant",
                    type: "message",
                    stop_reason: "tool_use",
                    content: [{ type: "tool_use", id: `p${step}`, name, input }],
                  },
            ),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({
        provider,
        model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
        apiKey: "offline",
      }),
    });
    agent.autoApprove = true;
    await assert.rejects(agent.send("Write notes"), /was cut off/);
    await agent.cancel();
    assert.equal(session.model.capture().read("notes")?.content, "Kept");
    const events = actions(agent.current().transcript);
    assert.equal(events[0]?.["decision"], "approve");
    assert.deepEqual(events[0]?.["resources"], ["notes"]);
    const interruption = events.at(-1)!;
    assert.deepEqual(interruption["discarded"], ["notes"]);
    assert.deepEqual(interruption["persisted"], [
      {
        resources: ["notes"],
        documentId: session.model.capture().documentId,
        commit: session.history.capture().cursor,
      },
    ]);
    assert.deepEqual(interruption["resultingRevision"], {
      documentId: session.model.capture().documentId,
      revision: session.model.capture().revision,
      commit: session.history.capture().cursor,
    });
    session.dispose();
  });
}

test("legacy chat migration retains the released provider session identity", () => {
  const chats = migrateAgentChats({
    provider: "openai",
    model: "gpt-6-sol",
    sessionId: "released-session",
    transcript: [{ role: "user", content: "Continue" }],
  });
  assert.equal(chats.chats[0]?.sessionId, "released-session");
});

test("restored reviews verify the saved base against its claimed identity", async () => {
  const { session, agent } = fixture();
  await agent.send("Add a welcome sign");
  const chats = session.chats();
  const pending = chats.chats[0]!.pendingReview!;
  const forged = {
    ...pending,
    base: writeProjectWorkspace({
      ...readProjectWorkspace(pending.base),
      "logic:0": 'print("Forged base"); return;',
    }),
  };
  chats.chats[0]!.pendingReview = forged;
  await session.saveChats(chats);
  const reopened = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await assert.rejects(reopened.approve(), /project changed/i);
  session.dispose();
});

for (const provider of ["openai", "anthropic"] as const) {
  test(`${provider} interruption retains the applied identity when a human edit follows approval`, async (t) => {
    const { session } = fixture();
    let appliedDocument = "";
    let appliedCommit = "";
    let human: Promise<unknown> | undefined;
    session.subscribe(() => {
      if (session.history.capture().commits.length === 2 && !appliedCommit) {
        appliedDocument = session.model.capture().documentId;
        appliedCommit = session.history.capture().cursor!;
        human = session.submit({
          proposal: session.model.propose(session.model.capture(), "Human", [
            { key: "words", content: '[["look",1],["human",2]]' },
          ]),
          label: "Human",
          origin: "words",
          author: "creator",
        });
      }
    });
    let requests = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          ++requests > 1
            ? ""
            : providerSse(
                provider,
                provider === "openai"
                  ? {
                      id: "r",
                      output: [
                        {
                          type: "function_call",
                          call_id: "p",
                          name: "propose_changes",
                          arguments: JSON.stringify({
                            label: "Kept",
                            changes: [{ key: "notes", content: "Kept" }],
                          }),
                        },
                      ],
                    }
                  : {
                      id: "r",
                      role: "assistant",
                      type: "message",
                      stop_reason: "tool_use",
                      content: [
                        {
                          type: "tool_use",
                          id: "p",
                          name: "propose_changes",
                          input: { label: "Kept", changes: [{ key: "notes", content: "Kept" }] },
                        },
                      ],
                    },
              ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({
        provider,
        model: provider === "openai" ? "gpt-6-sol" : "claude-opus-5-5",
        apiKey: "offline",
      }),
    });
    agent.autoApprove = true;
    await assert.rejects(agent.send("Write notes"), /was cut off/);
    await human;
    await agent.cancel();
    assert.notEqual(session.model.capture().documentId, appliedDocument);
    assert.deepEqual(actions(agent.current().transcript).at(-1)?.["persisted"], [
      { resources: ["notes"], documentId: appliedDocument, commit: appliedCommit },
    ]);
    session.dispose();
  });
}

test("a completed $0.402 reply fits a $0.60 budget without reserving another request", async (t) => {
  const { session } = fixture();
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        providerSse("openai", {
          id: "r",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Done." }],
            },
          ],
          usage: { input_tokens: 201000, output_tokens: 0 },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "openai", model: "gpt-6-sol", apiKey: "offline", budgetUsd: 0.6 }),
  });
  let spent = 0;
  let paused = false;
  agent.subscribe(() => {
    spent = Math.max(spent, agent.task?.spent ?? 0);
    if (agent.task?.status === "paused") {
      paused = true;
      agent.cancel();
    }
  });
  try {
    await agent.send("Describe the project");
    assert.equal(paused, false);
    assert.equal(spent, 0.402);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(agent.current().messages.at(-1)?.text, "Done.");
  } finally {
    session.dispose();
  }
});

test("a shared agent first opened for questions adopts the editor approval drain", async () => {
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Room", [
      { key: "logic:1", content: 'print("Room"); return;' },
    ]),
    label: "Room",
    origin: "logic",
    author: "creator",
  });
  const options = {
    session,
    profileId: "2.936" as const,
    config: () => ({ provider: "stub" as const, model: "stub", apiKey: "" }),
  };
  const first = borrowWorkspaceAgent(options);
  let drains = 0;
  const panel = borrowWorkspaceAgent({
    ...options,
    beforeApprove: async () => {
      drains++;
      throw new Error("Pending editor buffer");
    },
  });
  assert.equal(panel, first);
  await panel.send("Add sign");
  assert.ok(panel.pending());
  await assert.rejects(panel.approve(), /Pending editor buffer/);
  assert.equal(drains, 1);
  assert.ok(panel.pending());
  session.dispose();
});

test("completed spend stays with its chat when another chat is opened", async () => {
  const { session } = fixture();
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "openai", model: "gpt-6-sol", apiKey: "placeholder" }),
    conversation(_config, transcript, run) {
      return {
        setAvailableTools() {},
        appendToolResults() {},
        getTranscript: () => transcript,
        async sendUserMessage() {
          return run.request(async () => {
            run.recordUsage({ input: 10000, cachedInput: 0, cacheWriteInput: 0, output: 5000 });
            return { text: "Ready.", toolCalls: [] };
          });
        },
        async complete() {
          return { text: "Ready.", toolCalls: [] };
        },
      };
    },
  });
  await agent.send("Describe the room.");
  const chat = agent.chats()[0]!;
  assert.equal(agent.task?.status, "idle");
  assert.equal(agent.task?.reportedSpent, 0.07);
  agent.newChat();
  const freshTask = agent.task;
  assert.equal(freshTask, null);
  agent.resume(chat.id);
  assert.equal(agent.task?.reportedSpent, 0.07);
  session.dispose();
});

for (const failed of [false, true])
  test(`background task keeps its identity and spend until final save ${failed ? "fails" : "finishes"}`, async () => {
    const { session } = fixture();
    let requests = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "openai", model: "gpt-6-sol", apiKey: "placeholder" }),
      conversation(_config, transcript, run) {
        return {
          setAvailableTools() {},
          appendToolResults() {},
          getTranscript: () => transcript,
          async sendUserMessage() {
            return run.request(async () => {
              requests++;
              run.recordUsage({
                input: requests * 10000,
                cachedInput: 0,
                cacheWriteInput: 0,
                output: requests * 5000,
              });
              return {
                text: requests === 1 ? "Foreground ready." : "Background ready.",
                toolCalls: [],
              };
            });
          },
          async complete() {
            return { text: "Ready.", toolCalls: [] };
          },
        };
      },
    });
    await agent.send("Describe this room.");
    const foreground = agent.current().id;
    const flush = session.flush;
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    session.flush = async () => {
      if (
        agent
          .chats()
          .some((chat) => chat.background && chat.messages.some((message) => message.spend))
      ) {
        saving.resolve();
        await release.promise;
        if (failed) throw new Error("Conversation storage rejected the write.");
      }
      await flush();
    };
    const finished = agent.background("Next room", "Describe the next room.").then(
      () => null,
      (cause: unknown) => cause,
    );
    try {
      await saving.promise;
      const background = agent.chats().find((chat) => chat.background)!;
      const reply = background.messages.find((message) => message.role === "assistant")!;
      assert.equal(
        agent.current().id,
        foreground,
        "background work leaves the visible conversation selected",
      );
      assert.equal(agent.busy, true);
      assert.equal(
        agent.task?.reportedSpent,
        0.14,
        "busy controls keep the background request's reported spend",
      );
      assert.equal(
        agent.activeRequest?.id,
        reply.taskId,
        "busy controls retain the background request identity",
      );
      assert.equal(
        agent.canSteer,
        false,
        "a task saving its final reply no longer accepts corrections",
      );
      assert.equal(reply.spend?.amount, 0.14);
    } finally {
      release.resolve();
      const outcome = await finished;
      assert.equal(outcome instanceof Error, failed);
      session.flush = flush;
      session.dispose();
    }
    assert.equal(agent.busy, false);
    assert.equal(agent.activeRequest, null);
    assert.equal(
      agent.task?.reportedSpent,
      0.07,
      "completed background work restores the foreground task projection",
    );
    assert.equal(Boolean(agent.chatSaveError), failed);
  });

test("background work retains image spend and a new person request starts a fresh allowance", async () => {
  const { beginProviderTask, trackImageSpend } = await import("../src/agent/providerBudget.ts");
  const { session } = fixture();
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "", budgetUsd: 1 }),
  });
  beginProviderTask(1);
  trackImageSpend()(0.8);
  await agent.background("Next room", "Tell me about this room");
  agent.resume(agent.chats().find((chat) => chat.background)!.id);
  assert.equal(agent.task?.spent, 0.8);
  const settlePreviousImage = trackImageSpend();
  await agent.send("Tell me about this room");
  assert.equal(agent.task?.spent, 0);
  settlePreviousImage(0.1);
  assert.equal(agent.task?.spent, 0, "a late image response settles its original task");
  session.dispose();
});

test("selected art tools use the workspace review and one Undo", async () => {
  const { BRIDGE_SOURCE } = await import("../../test/studioAgentFixtures.ts");
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Bridge", [
      { key: "picture:1", content: BRIDGE_SOURCE },
    ]),
    label: "Bridge",
    origin: "picture",
    author: "creator",
  });
  const before = session.model.capture().read("picture:1")!.content;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await agent.send(
    "bad: make this bridge walkable",
    "Current room 1\nSelection: PICTURE 1 · Bridge\nSelected item ids: bridge. Lens: priority.",
  );
  assert.equal(agent.pending()?.changes().length, 1);
  assert.equal(agent.pending()?.changes()[0]?.key, "picture:1");
  assert.equal(session.model.capture().read("picture:1")!.content, before);
  assert.ok(
    agent.current().transcript.some((entry) => JSON.stringify(entry).includes("locked-plane")),
  );
  await agent.approve();
  assert.notEqual(session.model.capture().read("picture:1")!.content, before);
  await session.undo();
  assert.equal(session.model.capture().read("picture:1")!.content, before);
  session.dispose();
});

/** One edit_selection call; every field its operation leaves out is null. */
function selectionEdit(
  list: "pictureOps" | "spriteOps",
  operation: Record<string, unknown>,
): (last: AgentToolResult) => { name: string; input: Record<string, unknown> } {
  const tool = SELECTION_TOOLS.find((entry) => entry.name === "edit_selection")!;
  const { required } = (
    tool.parameters.properties[list] as { items: { required: readonly string[] } }
  ).items;
  return (last) => ({
    name: "edit_selection",
    input: {
      baseRevision: last.details?.["baseRevision"],
      summary: "Took it out.",
      pictureOps: null,
      spriteOps: null,
      [list]: [Object.fromEntries(required.map((field) => [field, operation[field] ?? null]))],
    },
  });
}
const readSelection = { name: "read_edit_context", input: { images: false } };
const finishWith = (testReasons: readonly unknown[] = []) => ({
  name: "finish",
  input: { testReasons },
});
const change = (label: string, changes: readonly { key: string; content: string | null }[]) => ({
  name: "propose_changes",
  input: { label, changes },
});
const ROOM = { "logic:1": "return;" };
const KEY_CODE = 'if (isset(f36)) { print("A brass key"); } set(f36); return;';
for (const [kind, { parts = {}, context = "", steps }] of Object.entries<{
  parts?: Record<string, ProjectContent>;
  context?: string;
  steps: Parameters<typeof scriptedAgent>[1];
}>({
  "a deleted picture item": {
    parts: { "picture:1": BRIDGE_SOURCE },
    context:
      "Current room 1\nSelection: PICTURE 1 · Bridge\nSelected item ids: bridge. Lens: visual.",
    steps: [
      readSelection,
      selectionEdit("pictureOps", { type: "deleteItem", itemId: "bridge" }),
      finishWith(),
    ],
  },
  "a deleted cel": {
    parts: { "view:2": ROBOT_VIEW },
    context: "Current room 1\nSelection: VIEW 2 · Robot\nSelected VIEW 2, loop 0, cel 1.",
    steps: [
      readSelection,
      selectionEdit("spriteOps", { type: "deleteCel", loop: 0, cel: 1 }),
      finishWith(),
    ],
  },
  "a batch of names": {
    parts: { "logic:1": KEY_CODE },
    steps: [
      {
        name: "propose_names",
        input: {
          names: [
            {
              kind: "flag",
              id: 36,
              name: "key_found",
              logic: null,
              rename: null,
              evidence: ["Changed", "Read"].map((role) => ({
                logic: 1,
                line: 1,
                role,
                text: KEY_CODE,
                nearbyMessages: ["A brass key"],
              })),
            },
          ],
        },
      },
      finishWith(),
    ],
  },
  "a new room": {
    steps: [
      change("Cellar", [
        { key: "logic:0", content: "if (isset(f40)) { new.room(2); } return;" },
        { key: "logic:2", content: "return;" },
        { key: "picture:2", content: "vis 4\nfill 0,0\nend\n" },
      ]),
      finishWith(),
    ],
  },
  "a deleted room": {
    parts: ROOM,
    steps: [
      change("Remove the room", [
        { key: "logic:1", content: null },
        { key: "picture:1", content: null },
      ]),
      finishWith(),
    ],
  },
  "a new test that still fails": {
    parts: ROOM,
    steps: [
      change("Score", [
        {
          key: "tests",
          content: JSON.stringify({
            format: "monotio.agi.tests.v2",
            tests: [{ name: "Open door", room: 1, steps: [], expect: { score: 99 } }],
          }),
        },
      ]),
      finishWith([{ test: "Open door", reason: "the door has no score yet." }]),
    ],
  },
}))
  test(`${kind} goes in without asking, and Undo beside the message brings the game back, also after a reload in another chat`, async () => {
    const opened = fixture();
    const { session } = opened;
    if (Object.keys(parts).length)
      await session.submit({
        proposal: session.model.propose(
          session.model.capture(),
          "Mine",
          Object.entries(parts).map(([key, content]) => ({ key, content })),
        ),
        label: "Mine",
        origin: "logic",
        author: "creator",
      });
    const before = session.model.capture().documents();
    useAutoApply().setEnabled(true);
    const { agent, results } = scriptedAgent(session, steps);
    await agent.send("Do it", context);
    assert.equal(agent.pending(), null, JSON.stringify(results));
    assert.notDeepEqual(session.model.capture().documents(), before, JSON.stringify(results));
    const after = session.model.capture().documents();
    const message = agent.current().messages.find((entry) => entry.commit)!.id;
    assert.equal(agent.reviewOutcome(message), "Applied automatically");
    await agent.undoMessage(message);
    assert.deepEqual(session.model.capture().documents(), before);
    await agent.redoMessage(message);
    assert.deepEqual(session.model.capture().documents(), after);
    await session.flush();
    const saved = opened.saved();
    session.dispose();
    const again = fixture(undefined, true, undefined, saved);
    again.agent.newChat();
    assert.equal(again.agent.reviewOutcome(message), "Applied");
    await again.agent.undoMessage(message);
    assert.deepEqual(again.session.model.capture().documents(), before);
    assert.equal(again.agent.reviewOutcome(message), "Undone");
    again.session.dispose();
  });

for (const made of ["before", "after"] as const)
  test(`Undo beside a message leaves an unsaved edit made ${made} it alone`, async () => {
    const { session } = fixture();
    const line = { key: "logic:0", content: "return; // My line" };
    if (made === "before") session.drafts().stageTransaction([line]);
    const before = session.model.capture().documents();
    useAutoApply().setEnabled(true);
    const { agent } = scriptedAgent(session, [
      change("Notes", [{ key: "notes", content: "The Agent's notes" }]),
      finishWith(),
    ]);
    await agent.send("Write notes");
    const after = session.model.capture().documents();
    assert.notDeepEqual(after, before);
    if (made === "after") session.drafts().stageTransaction([line]);
    const message = agent.current().messages.find((entry) => entry.commit)!.id;
    const { version } = session.history.place;
    for (const [move, documents] of [
      ["undoMessage", before],
      ["redoMessage", after],
    ] as const) {
      await agent[move](message);
      assert.deepEqual(session.model.capture().documents(), documents);
      assert.deepEqual(session.drafts().changes(), [line]);
    }
    // Its own step back when nothing came later, else a change of its own on top.
    assert.equal(session.history.place.version === version, made === "before");
    session.dispose();
  });

test("Undo beside a message pressed before the unsaved edits have loaded leaves them alone", async () => {
  const { session } = fixture();
  const before = session.model.capture().documents();
  useAutoApply().setEnabled(true);
  const { agent } = scriptedAgent(session, [
    change("Notes", [{ key: "notes", content: "The Agent's notes" }]),
    finishWith(),
  ]);
  await agent.send("Write notes");
  const message = agent.current().messages.find((entry) => entry.commit)!.id;
  const drafts = session.drafts();
  const line = { key: "logic:0", content: "return; // My line" };
  drafts.stageTransaction([line]);
  // While they load, the edits cannot say yet that one of them is the later step.
  let loaded = false;
  const next = drafts.next;
  const ready = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
    loaded = true;
  });
  Object.assign(drafts, {
    ready,
    next: (direction: "undo" | "redo") => (loaded ? next(direction) : "version"),
  });
  await agent.undoMessage(message);
  assert.deepEqual(session.model.capture().documents(), before);
  assert.deepEqual(drafts.changes(), [line]);
  session.dispose();
});

test("a change that leaves an error goes in, says so, and has its Undo beside the message", async () => {
  const { session } = fixture(undefined, false);
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Mine", [
      { key: "logic:0", content: 'if (said("look")) { v40 = 1; new.room.v(v40); } return;' },
      { key: "logic:1", content: "return;" },
    ]),
    label: "Mine",
    origin: "logic",
    author: "creator",
  });
  const before = session.model.capture().documents();
  useAutoApply().setEnabled(true);
  const { agent, results } = scriptedAgent(session, [
    change("Remove the room", [{ key: "logic:1", content: null }]),
    finishWith(),
  ]);
  await agent.send("Remove the room");
  assert.equal(agent.pending(), null, JSON.stringify(results));
  assert.equal(session.model.capture().read("logic:1"), undefined);
  const message = agent.current().messages.find((entry) => entry.commit)!.id;
  assert.equal(agent.reviewOutcome(message), "Applied automatically");
  assert.equal(agent.error, "This change left errors. Check Problems, or choose Undo this.");
  assert.match(String(results[0]!.message), /Changes applied .* logic:1 is still used by logic:0/);
  await agent.undoMessage(message);
  assert.deepEqual(session.model.capture().documents(), before);
  assert.equal(agent.error, "");
  session.dispose();
});

test("a change goes in beside another part that the creator changed while the Agent worked", async () => {
  const { session } = fixture();
  const mine = 'print("Mine"); return;';
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      appendToolResults() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            { id: "draw", name: "write_picture", input: { room: 1, source: "vis 4\nend\n" } },
          ],
        };
      },
      async complete() {
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Typing", [
            { key: "logic:0", content: mine },
          ]),
          label: "Typing",
          origin: "logic",
          author: "creator",
        });
        return { text: "Painted it red.", toolCalls: [] };
      },
    }),
  });
  agent.autoApprove = true;
  await agent.send("Paint it red");
  assert.equal(agent.pending(), null, agent.error);
  assert.equal(session.model.capture().read("logic:0")!.content, mine);
  assert.equal(session.model.capture().read("picture:1")!.content, "vis 4\nend\n");
  session.dispose();
});

test("evidence naming batches all binding kinds for review with byte-preserving renames", async () => {
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Named code", [
      { key: "bindings", content: '{"old_name":{"kind":"flag","num":36}}' },
      {
        key: "logic:1",
        content:
          'set(old_name); if (isset(old_name)) { print(m1); } set.view(o1, 1); get(i0); return; #message 1 "A brass key"',
      },
      { key: "view:1", content: (await import("../../test/studioAgentFixtures.ts")).DOT_EGO },
      { key: "inventory", content: '[{"name":"Key","startingRoom":1}]' },
    ]),
    label: "Named code",
    origin: "logic",
    author: "creator",
  });
  const before = session.model.capture();
  const payload = before.lastAdmissibleBuild!.files();
  const names = [
    { kind: "flag", id: 36, name: "key_found", rename: "old_name" },
    { kind: "object", id: 1, name: "key_actor", rename: null },
    { kind: "inventory", id: 0, name: "brass_key", rename: null },
    { kind: "message", id: 1, name: "key_hint", rename: null },
  ].map((item) => ({
    ...item,
    logic: item.kind === "message" ? 1 : null,
    evidence: (item.kind === "flag" ? ["Changed", "Read"] : ["Used"]).map((role) => ({
      logic: 1,
      line: 1,
      role,
      text: String(before.read("logic:1")!.content),
      nearbyMessages: ["A brass key"],
    })),
  }));
  const namingResults: unknown[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      async sendUserMessage() {
        return {
          toolCalls: [
            { id: "names", name: "propose_names", input: { names } },
            {
              id: "reserve",
              name: "reserve_name",
              input: { name: "extra_state", kind: "flag", id: 37, bindings: null },
            },
            {
              id: "reuse",
              name: "reserve_name",
              input: { name: "key_found", kind: "flag", id: 36, bindings: null },
            },
          ],
        };
      },
      appendToolResults(results) {
        namingResults.push(...results);
      },
      async complete() {
        return { text: "Named the key from its code.", toolCalls: [] };
      },
      getTranscript() {
        return [];
      },
    }),
  });
  await agent.send("Name the key from its code", "");
  assert.ok(agent.pending(), JSON.stringify(namingResults));
  assert.ok(
    String(
      agent
        .pending()!
        .changes()
        .find((c) => c.key === "bindings")?.content,
    ).includes("brass_key"),
  );
  assert.deepEqual(
    JSON.parse(
      String(
        agent
          .pending()!
          .changes()
          .find((change) => change.key === "bindings")!.content,
      ),
    ).key_found.evidence,
    names[0]!.evidence,
    "reusing a reservation retains its reviewed evidence",
  );
  assert.equal(session.model.capture().documentId, before.documentId);
  await agent.approve();
  assert.deepEqual(session.model.capture().lastAdmissibleBuild!.files(), payload);
  await session.undo();
  assert.equal(session.model.capture().read("bindings")!.content, before.read("bindings")!.content);
  session.dispose();
});

test("read-only agent inspects selected art and withdraw clears every pending edit", async () => {
  const { BRIDGE_SOURCE } = await import("../../test/studioAgentFixtures.ts");
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Bridge", [
      { key: "picture:1", content: BRIDGE_SOURCE },
    ]),
    label: "Bridge",
    origin: "picture",
    author: "creator",
  });
  const context =
    "Current room 1\nSelection: PICTURE 1 · Bridge\nSelected item ids: bridge. Lens: priority.";
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await agent.ask("impossible: make the ceiling walkable", context);
  assert.ok(
    agent.current().transcript.some((entry) => JSON.stringify(entry).includes("selectionArea")),
  );
  assert.equal(agent.pending(), null);
  await agent.send("withdraw: make this bridge walkable", context);
  assert.equal(agent.pending(), null);
  session.dispose();
});

test("selection context carries the live horizon and actor probe", async () => {
  const { BRIDGE_SOURCE, DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Bridge", [
      { key: "picture:1", content: BRIDGE_SOURCE },
      { key: "view:0", content: DOT_EGO },
    ]),
    label: "Bridge",
    origin: "picture",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    runtime: () => ({
      engine: {
        state: () => ({ room: 1, horizon: 112 }),
        objects: () => [
          { num: 0, view: 0, loop: 0, cel: 0, x: 64, y: 130, priority: 12, fixedPriority: false },
        ],
      },
    }),
  });
  await agent.ask(
    "impossible: change the selection",
    "Current room 1\nSelection: PICTURE 1 · Bridge\nSelected item ids: bridge. Lens: priority.",
  );
  const result = agent
    .current()
    .transcript.flatMap((entry) => {
      try {
        return [
          JSON.parse(String((entry as { text?: string }).text)) as {
            result?: { details?: Record<string, unknown> };
          },
        ];
      } catch {
        return [];
      }
    })
    .find((entry) => entry.result?.details?.["selectionArea"])?.result?.details;
  assert.equal((result?.["walkable"] as { overall: number })?.overall, 55 * 160 - 356);
  assert.equal((result?.["roomContext"] as { standIn?: { x: number } })?.standIn?.x, 64);
  session.dispose();
});

test("selected VIEW edits share review, preserve other cels and Undo", async () => {
  const { ROBOT_VIEW } = await import("../../test/studioAgentFixtures.ts");
  const { parseView } = await import("../../src/view/view.ts");
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Robot", [
      { key: "view:2", content: ROBOT_VIEW },
    ]),
    label: "Robot",
    origin: "view",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });
  await agent.send(
    "Make the eyes blue",
    "Current room 1\nSelection: VIEW 2 · Robot\nSelected VIEW 2, loop 1, cel 0.",
  );
  const change = agent
    .pending()
    ?.changes()
    .find((change) => change.key === "view:2");
  assert.ok(change, JSON.stringify(agent.current().transcript));
  const result = parseView(change.content as Uint8Array);
  assert.deepEqual(
    result.loops[0]!.cels[1]!.pixels,
    parseView(ROBOT_VIEW).loops[0]!.cels[1]!.pixels,
  );
  await agent.approve();
  await session.undo();
  assert.deepEqual(session.model.capture().read("view:2")!.content, ROBOT_VIEW);
  session.dispose();
});

test("selected art carries reference handles and thumbnails once, then reuses the transcript", async () => {
  const { BRIDGE_SOURCE } = await import("../../test/studioAgentFixtures.ts");
  const { session } = fixture();
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Bridge", [
      { key: "picture:1", content: BRIDGE_SOURCE },
    ]),
    label: "Bridge",
    origin: "picture",
    author: "creator",
  });
  let attached = true;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    runtime: () => ({
      referenceArt: async () => ({
        art: [
          {
            id: "art-0123456789",
            label: "Bridge reference",
            target: { kind: "room", num: 1 },
            note: "",
            attached,
            pixels: () => ({ width: 1, height: 1, rgba: new Uint8Array([0, 0, 170, 255]) }),
          },
        ],
      }),
    }),
  });
  const context =
    "Current room 1\nSelection: PICTURE 1 · Bridge\nSelected item ids: bridge. Lens: priority.";
  await agent.send("Match the reference", context);
  assert.match(
    agent.current().messages.at(-1)!.text,
    /I viewed art-0123456789.*one image \(72x72\)/,
  );
  const first = agent.current().transcript;
  attached = false;
  await agent.send("Match the reference", context);
  assert.deepEqual(agent.current().transcript.slice(0, first.length), first);
  const lastRequest = agent
    .current()
    .transcript.findLast((entry) => (entry as { role?: string }).role === "user") as {
    text: string;
    images: unknown[];
  };
  assert.equal(lastRequest.images.length, 0);
  assert.ok(!lastRequest.text.includes("### REFERENCE ART"));
  session.dispose();
});

test("the Agent can look at reference art only while the game has some", async () => {
  const { session } = fixture();
  const art = {
    id: "art-0123456789",
    label: "Room plate",
    target: { kind: "room" as const, num: 1 },
    note: "",
    attached: true,
    pixels: () => ({ width: 1, height: 1, rgba: new Uint8Array([0, 0, 170, 255]) }),
  };
  const collection: (typeof art)[] = [];
  const offered: boolean[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    runtime: () => ({ referenceArt: async () => ({ art: collection }) }),
    conversation: () => ({
      setAvailableTools: (names) =>
        void offered.push(names?.includes("read_reference_image") ?? true),
      getTranscript: () => [],
      appendToolResults() {},
      sendUserMessage: async () => ({ text: "Done.", toolCalls: [] }),
      complete: async () => ({ toolCalls: [] }),
    }),
  });
  try {
    await agent.send("Describe the room");
    collection.push(art);
    await agent.send("Describe the room again");
    assert.deepEqual(offered, [false, true]);
  } finally {
    session.dispose();
  }
});

test("the agent creates a Launch from a request, proposed for review with one Undo", async () => {
  const { session } = fixture();
  const capture = session.model.capture();
  await session.submit({
    proposal: session.model.propose(capture, "Add room 8", [
      { key: "logic:8", content: "return;" },
      { key: "picture:8", content: "vis 1\nfill 0,0\nend\n" },
    ]),
    label: "Add room 8",
    origin: "logic",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
  });

  await agent.send("make a launch for the vacuum death in Room 8", "Current room 8");
  const pending = agent.pending();
  assert.ok(pending, "a proposal is held for review");
  const changes = pending.changes();
  const worldChange = changes.find((change) => change.key === "world");
  assert.ok(worldChange, "the proposal changes the world document");
  const world = JSON.parse(String(worldChange.content));
  assert.ok(world.launches?.["8"], "room 8 has launches");
  const launch = world.launches["8"].entries[0];
  assert.equal(launch.name, "Vacuum death");
  assert.deepEqual(launch.cameFrom, { room: 7, edge: 4 });
  assert.deepEqual(launch.flags, { "77": true });
  assert.deepEqual(launch.variables, { "90": 123 });

  // Approve the proposal
  await agent.approve();
  const committedContent = session.model.capture().read("world")?.content;
  assert.ok(committedContent, "world document is committed");
  const committedWorld = JSON.parse(String(committedContent));
  assert.equal(committedWorld.launches?.["8"]?.entries[0]?.name, "Vacuum death");

  // One Undo removes the launch
  await session.undo();
  const undoneContent = session.model.capture().read("world")?.content;
  const undoneWorld = undoneContent ? JSON.parse(String(undoneContent)) : undefined;
  assert.equal(undoneWorld?.launches?.["8"], undefined, "one Undo removes the launched state");

  session.dispose();
});

test("applied review resolves exact historical resources and spend after reload and export", async () => {
  const { session, agent, saved } = fixture();
  await agent.send("Add a welcome sign");
  const pending = agent.current().pendingReview!;
  await agent.approve();
  await session.flush();
  const result = agent.reviewFor(pending.messageId)!;
  assert.equal(result.baseDocumentId, pending.baseDocumentId);
  assert.equal(result.baseRevision, pending.baseRevision);
  assert.deepEqual(result.base, pending.base);
  assert.deepEqual(result.candidate, pending.candidate);
  const { session: reopenedSession, agent: reopened } = fixture(
    undefined,
    true,
    undefined,
    saved(),
  );
  try {
    assert.deepEqual(reopened.reviewFor(pending.messageId), result);
    const message = reopened
      .current()
      .messages.find((message) => message.id === pending.messageId)!;
    assert.deepEqual(message.spend, { amount: 0, budget: 5, priceKnown: false, incomplete: false });
    assert.equal(
      message.review,
      undefined,
      "applied resources project history without copied workspaces",
    );
    const zip = await buildProjectZip(saved());
    const exported = await readGameZip(zip);
    assert.deepEqual(exported.project?.chats, saved().chats);
  } finally {
    session.dispose();
    reopenedSession.dispose();
  }
});

for (const admission of ["withdraw", "auto"] as const) {
  test(`Create captures the native version read before ${admission === "auto" ? "an auto-approved edit and after it" : "withdrawing staged edits"}`, async () => {
    const { session } = fixture();
    const before = session.model.capture().documentId;
    const nativeBefore = computeResourceRevision(
      Object.fromEntries(session.model.capture().lastAdmissibleBuild!.files()),
    );
    const advances: [string, string][] = [];
    const source = 'print("Native read"); return;';
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      runtime: () => ({ advanceRevision: (before, after) => advances.push([before, after]) }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "before",
                name: "read_picture",
                input: { num: 1, offset: null, limit: null, include: "source" },
              },
              admission === "auto"
                ? {
                    id: "edit",
                    name: "propose_changes",
                    input: { label: "Change boot", changes: [{ key: "logic:0", content: source }] },
                  }
                : { id: "edit", name: "write_logic", input: { room: 0, source } },
              { id: "after", name: "read_logic", input: { num: 0, offset: null, limit: null } },
              ...(admission === "withdraw"
                ? [{ id: "withdraw", name: "withdraw_changes", input: { reason: null } }]
                : []),
            ],
          };
        },
        appendToolResults(results) {
          assert.ok(
            results.every(({ result }) => result.success),
            JSON.stringify(results),
          );
        },
        async complete() {
          return { text: "Captured", toolCalls: [] };
        },
      }),
    });
    agent.autoApprove = admission === "auto";
    try {
      await agent.send("Inspect boot changes");
      const result = agent.current().messages.at(-1)!.result;
      if (result?.kind !== "resources") assert.fail("Missing Create native captures");
      assert.deepEqual(result.resources, ["picture:1", "logic:0"]);
      assert.deepEqual(
        capturedResourceDocuments(result, "logic:0")["logic:0"],
        assembleLogic(source, { dictionary: new Map() }).payload,
      );
      if (admission === "withdraw") {
        assert.equal(session.model.capture().documentId, before);
        assert.deepEqual(advances, []);
      } else {
        assert.deepEqual(advances, [
          [nativeBefore, session.model.capture().lastAdmissibleBuild!.identity.revision],
        ]);
      }
    } finally {
      session.dispose();
    }
  });
}

test("Create captures native game-test definitions through serialization and reload", async () => {
  const { GAME_TESTS_FORMAT } = await import("../../src/agent/gameTestFormat.ts");
  const { session } = fixture();
  const tests = JSON.stringify({
    format: GAME_TESTS_FORMAT,
    tests: [{ name: "Stored wait", room: 1, steps: [{ action: "wait", ticks: 1 }] }],
  });
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Stored tests", [
      { key: "tests", content: tests },
      { key: "logic:1", content: "return;" },
    ]),
    label: "Stored tests",
    origin: "agent",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            { id: "tests", name: "read_game_tests", input: { names: null, offset: null } },
          ],
        };
      },
      appendToolResults(results) {
        assert.equal(results[0]!.result.success, true, JSON.stringify(results));
        assert.match(JSON.stringify(results[0]!.result), /Stored wait/);
      },
      async complete() {
        return { text: "Stored definitions", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Inspect stored tests");
    const chat = agent.current();
    const loaded = readAgentChats(
      JSON.parse(
        JSON.stringify({ format: "monotio.agi.chats", version: 1, active: chat.id, chats: [chat] }),
      ),
    );
    const result = loaded.chats[0]!.messages.at(-1)!.result;
    if (result?.kind !== "resources") assert.fail("Missing native test definitions capture");
    assert.deepEqual(result.resources, ["tests"]);
    assert.deepEqual(
      capturedResourceDocuments(result, "tests")["tests"],
      new TextEncoder().encode(tests),
    );
  } finally {
    session.dispose();
  }
});

for (const provider of ["anthropic", "openai"] as const)
  test(`${provider} rejected key shows a plain error and keeps the raw text on the thrown error`, async (t) => {
    const { session } = fixture();
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          JSON.stringify(
            provider === "openai"
              ? { error: { message: "Incorrect API key provided", code: "invalid_api_key" } }
              : { type: "error", error: { type: "authentication_error", message: "invalid key" } },
          ),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider, model: "test", apiKey: "bad" }),
    });
    await assert.rejects(agent.send("Write notes"), (cause: unknown) => {
      assert.ok(cause instanceof ProviderRequestError);
      assert.match(cause.raw, /401/);
      assert.match(cause.raw, /Incorrect API key|invalid key/);
      return true;
    });
    const name = provider === "openai" ? "OpenAI" : "Anthropic";
    assert.equal(agent.task?.status, "paused");
    assert.equal(
      agent.task?.reason,
      `${name} did not accept your API key. Check it in AI settings.`,
    );
    session.dispose();
  });

test("every request of a chat lists the same tools: Play or Create, with or without an image key", async (t) => {
  const { session } = fixture();
  const listed: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    listed.push(JSON.stringify((JSON.parse(String(init.body)) as { tools: unknown }).tools));
    return new Response(
      providerSse("anthropic", {
        id: "r",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Hello" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  let imageGenerator: WorkspaceAgentRuntime["imageGenerator"];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "anthropic", model: "claude-opus-5-5", apiKey: "placeholder" }),
    runtime: () => ({ ...(imageGenerator ? { imageGenerator } : {}) }),
  });
  for (const configured of [false, true]) {
    imageGenerator = configured
      ? {
          provider: "openai",
          model: "gpt-image-2",
          supportsTransparency: false,
          generate: () => Promise.reject(new Error("not used")),
        }
      : undefined;
    await agent.ask("What is here?");
    await agent.send("What could change?");
  }
  assert.equal(listed.length, 4);
  assert.equal(new Set(listed).size, 1);
  assert.match(listed[0]!, /generate_picture_art/);
  session.dispose();
});

for (const provider of ["anthropic", "openai", "gemini"] as const)
  test(`${provider} error text stays out of the saved chat`, async (t) => {
    const { session } = fixture();
    const message = "Bad key made-up-key for org-AbCd1234EfGh";
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          JSON.stringify(
            provider === "anthropic"
              ? { type: "error", error: { type: "authentication_error", message } }
              : { error: { message, code: "invalid_api_key", status: "UNAUTHENTICATED" } },
          ),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider, model: "test", apiKey: "made-up-key" }),
    });
    await agent.send("Write notes").catch(() => undefined);
    await session.flush();
    const saved = JSON.stringify(session.chats());
    assert.match(saved, /Write notes/);
    assert.doesNotMatch(saved, /made-up-key|AbCd1234|Bad key/);
    session.dispose();
  });

for (const restore of [false, true]) {
  for (const retry of [false, true])
    test(`Tests merge by name: ${retry ? "queued retry" : "direct commit"}, ${restore ? "restored" : "live"} review keeps creator edits to echoed names and later changed names win`, async () => {
      const { session } = fixture();
      const document = (tests: readonly unknown[]) =>
        JSON.stringify({ format: "monotio.agi.tests.v2", tests });
      const save = async (tests: readonly unknown[]) =>
        session.submit({
          proposal: session.model.propose(session.model.capture(), "Tests", [
            { key: "tests", content: document(tests) },
          ]),
          label: "Tests",
          origin: "guided",
          author: "creator",
        });
      const base = [
        { name: "Echo", room: 1, steps: [], expect: { score: 1 } },
        { name: "Change", room: 1, steps: [] },
        { name: "Remove", room: 1, steps: [] },
      ];
      await save(base);
      let rounds = 0;
      const options = {
        session,
        profileId: "2.936" as const,
        config: () => ({ provider: "stub" as const, model: "stub", apiKey: "" }),
        conversation: () => ({
          setAvailableTools() {},
          getTranscript: () => [],
          appendToolResults() {},
          async sendUserMessage() {
            return {
              toolCalls: [
                {
                  id: "tests",
                  name: "propose_changes",
                  input: {
                    label: "Tests",
                    changes: [
                      {
                        key: "tests",
                        content: document([
                          base[0],
                          { ...base[1], expect: { score: 2 } },
                          { name: "Renamed", room: 1, steps: [] },
                        ]),
                      },
                    ],
                  },
                },
              ],
            };
          },
          async complete() {
            rounds++;
            return {
              toolCalls: [
                {
                  id: "finish",
                  name: "finish",
                  input: {
                    testReasons: ["Echo", "Change", "Remove", "Renamed"].map((test) => ({
                      test,
                      reason: "its room has not been built.",
                    })),
                  },
                },
              ],
            };
          },
        }),
      };
      const agent = createWorkspaceAgent(options);
      try {
        await agent.send("Write tests");
        assert.ok(agent.pending());
        await save([
          { ...base[0], expect: { score: 9 } },
          { ...base[1], expect: { score: 8 } },
          { ...base[2], expect: { score: 7 } },
          { name: "Creator", room: 1, steps: [] },
        ]);
        const reviewer = restore ? createWorkspaceAgent(options) : agent;
        assert.equal(
          reviewer.pending()!.problem,
          undefined,
          "test document history never stales a review",
        );
        if (retry) {
          const submit = session.submit;
          let interrupted = false;
          session.submit = async (edit) => {
            if (!interrupted) {
              interrupted = true;
              await submit({
                proposal: session.model.propose(session.model.capture(), "Queue tests", [
                  {
                    key: "tests",
                    content: document([
                      { ...base[0], expect: { score: 10 } },
                      { ...base[1], expect: { score: 8 } },
                      { ...base[2], expect: { score: 7 } },
                      { name: "Creator", room: 1, steps: [] },
                    ]),
                  },
                ]),
                label: "Queue tests",
                origin: "guided",
                author: "creator",
              });
              throw new StaleProposalError("Project changes are stale.");
            }
            return submit(edit);
          };
        }
        // The creator edited names this review touches, so Apply shows them before it wins.
        await assert.rejects(reviewer.approve(), /A test in this review changed/);
        await reviewer.approve(undefined, { shownTests: reviewer.pending()!.tests()!.touched });
        const current = JSON.parse(String(session.model.capture().read("tests")?.content)).tests;
        assert.deepEqual(
          current.map((test: { name: string }) => test.name),
          ["Echo", "Change", "Creator", "Renamed"],
        );
        assert.equal(
          current[0].expect.score,
          retry ? 10 : 9,
          "echoed base entries preserve concurrent edits",
        );
        assert.equal(current[1].expect.score, 2, "later changed name wins");
        assert.equal(rounds, 1);
        await session.undo();
        const undone = JSON.parse(String(session.model.capture().read("tests")?.content)).tests;
        assert.equal(
          undone[1].expect.score,
          8,
          "Undo retains the creator's earlier same-name version",
        );
      } finally {
        session.dispose();
      }
    });
}

test("An Agent turn that commits nothing has no Undo message and cannot undo a creator change", async () => {
  const { session } = fixture();
  const tests = [{ name: "Intro", room: 1, steps: [] }];
  const document = JSON.stringify({ format: "monotio.agi.tests.v2", tests });
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Creator tests", [
      { key: "tests", content: document },
    ]),
    label: "Creator tests",
    origin: "guided",
    author: "creator",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "echo",
              name: "propose_changes",
              input: {
                label: "Echo",
                changes: [
                  {
                    key: "tests",
                    content: JSON.stringify({ format: "monotio.agi.tests.v2", tests }, null, 2),
                  },
                ],
              },
            },
          ],
        };
      },
      async complete() {
        return { text: "Echo", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Echo tests");
    assert.ok(agent.pending());
    const before = session.history.capture().cursor;
    const submit = session.submit;
    let submissions = 0;
    session.submit = async (edit) => {
      submissions++;
      const outcome = await submit(edit);
      await submit({
        proposal: session.model.propose(session.model.capture(), "Creator later", [
          {
            key: "tests",
            content: JSON.stringify({
              format: "monotio.agi.tests.v2",
              tests: [...tests, { name: "Later", room: 1, steps: [] }],
            }),
          },
        ]),
        label: "Creator later",
        origin: "guided",
        author: "creator",
      });
      return outcome;
    };
    await agent.approve();
    assert.equal(
      submissions,
      0,
      "a no-op Agent sends no document write whose receipt can acquire a creator progress entry",
    );
    assert.equal(session.history.capture().cursor, before);
    const message = session
      .chats()
      .chats.flatMap((chat) => chat.messages)
      .find((message) => message.result?.kind === "changes");
    assert.ok(message);
    assert.equal(message.beforeCommit, undefined);
    assert.equal(message.commit, undefined);
    await assert.rejects(agent.undoMessage(message.id), /no applied changes/i);
    assert.equal(session.history.capture().cursor, before);
  } finally {
    session.dispose();
  }
});

for (const alreadyEqual of [false, true])
  test(`Undo message belongs to the Agent's actual commit, even if a creator commit lands before its receipt (${alreadyEqual ? "already equal no-op" : "real edit"})`, async () => {
    const { session } = fixture();
    const doc = (score: number) =>
      JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: [{ name: "Intro", room: 1, steps: [], expect: { score } }],
      });
    const save = async (score: number) =>
      session.submit({
        proposal: session.model.propose(session.model.capture(), "Creator", [
          { key: "tests", content: doc(score) },
        ]),
        label: "Creator",
        origin: "guided",
        author: "creator",
      });
    await save(0);
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "tests",
                name: "propose_changes",
                input: { label: "Change Intro", changes: [{ key: "tests", content: doc(1) }] },
              },
            ],
          };
        },
        async complete() {
          return {
            toolCalls: [
              {
                id: "finish",
                name: "finish",
                input: {
                  testReasons: [{ test: "Intro", reason: "it now expects score 1, as asked." }],
                },
              },
            ],
          };
        },
      }),
    });
    try {
      await agent.send("Change Intro");
      if (alreadyEqual) await save(1);
      const submit = session.submit;
      const before = session.history.capture().cursor;
      session.submit = async (edit) => {
        const result = await submit(edit);
        await submit({
          proposal: session.model.propose(session.model.capture(), "Creator later", [
            { key: "tests", content: doc(2) },
          ]),
          label: "Creator later",
          origin: "guided",
          author: "creator",
        });
        return result;
      };
      await agent.approve();
      const message = session
        .chats()
        .chats.flatMap((chat) => chat.messages)
        .find((message) => message.result?.kind === "changes")!;
      if (alreadyEqual) {
        assert.equal(message.commit, undefined);
        assert.equal(session.history.capture().cursor, before);
      } else {
        const own = session.history
          .capture()
          .commits.find((commit) => commit.messageId === message.id)!;
        assert.equal(message.commit, own.id);
        assert.equal(message.beforeCommit, own.parent);
        await assert.rejects(agent.undoMessage(message.id), /Later edits changed Tests\./);
        assert.equal(session.model.capture().read("tests")!.content, doc(2));
      }
    } finally {
      session.dispose();
    }
  });

for (const stored of [true, false])
  test(`Agent finish status starts a formatted chat reply (${stored ? "creator tests red" : "no tests silent"})`, async () => {
    const { session } = fixture();
    if (stored)
      await session.submit({
        proposal: session.model.propose(session.model.capture(), "Creator test", [
          {
            key: "tests",
            content: JSON.stringify({
              format: "monotio.agi.tests.v2",
              tests: [{ name: "Future", room: 5, steps: [] }],
            }),
          },
        ]),
        label: "Creator test",
        origin: "guided",
        author: "creator",
      });
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return {
            text: "Model reply",
            toolCalls: [
              {
                id: "proposal",
                name: "propose_changes",
                input: {
                  label: "Recolor",
                  changes: [{ key: "picture:1", content: "vis 2\nfill 0,0\nend\n" }],
                },
              },
              {
                id: "finish",
                name: "finish",
                input: {
                  testReasons: stored ? [{ test: "Future", reason: "needs room 5." }] : null,
                },
              },
            ],
          };
        },
        async complete() {
          throw new Error("A successful finish needs no further request");
        },
      }),
    });
    const before = session.history.capture().cursor;
    agent.autoApprove = true;
    try {
      await agent.submit({
        instruction: "Finish",
        mode: "create",
        formatReply: () => ({ text: "Formatted reply", context: "Task details" }),
      });
      assert.notEqual(session.history.capture().cursor, before);
      assert.equal(session.model.capture().read("picture:1")!.content, "vis 2\nfill 0,0\nend\n");
      assert.equal(
        agent.current().messages.at(-1)!.text,
        stored
          ? "1 test fails: Future\n- Future: needs room 5.\nFormatted reply"
          : "Formatted reply",
      );
    } finally {
      session.dispose();
    }
  });

test("The reason for a red test is told with the turn that gave it, not with the next answer", async () => {
  const { session } = fixture();
  await creatorSavesTests(session, [{ name: "Future", room: 5, steps: [] }]);
  const turns: LlmTurnResult[] = [
    {
      text: "Recolored.",
      toolCalls: [
        {
          id: "proposal",
          name: "propose_changes",
          input: {
            label: "Recolor",
            changes: [{ key: "picture:1", content: "vis 2\nfill 0,0\nend\n" }],
          },
        },
        {
          id: "finish",
          name: "finish",
          input: { testReasons: [{ test: "Future", reason: "needs room 5." }] },
        },
      ],
    },
    { text: "The door is on the left.", toolCalls: [] },
  ];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      sendUserMessage: async () => turns.shift()!,
      async complete() {
        throw new Error("Neither turn needs a further request");
      },
    }),
  });
  agent.autoApprove = true;
  try {
    await agent.send("Recolor the room");
    assert.match(agent.current().messages.at(-1)!.text, /- Future: needs room 5\./);
    await agent.send("Where is the door?");
    assert.equal(agent.current().messages.at(-1)!.text, "The door is on the left.");
  } finally {
    session.dispose();
  }
});

for (const explained of [false, true])
  test(`An implicit finish with a red proposed test asks for finish testReasons (${explained ? "reason in the reply" : "no reason"})`, async () => {
    const { session } = fixture();
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "tests",
                name: "write_game_tests",
                input: {
                  mode: "merge",
                  names: null,
                  tests: [{ name: "Future", room: 5, steps: [] }],
                },
              },
            ],
          };
        },
        async complete() {
          return { text: explained ? "Future needs room 5." : "Done", toolCalls: [] };
        },
      }),
    });
    try {
      await agent.send("Write tests first");
      assert.match(agent.error ?? "", /Not finished: give testReasons for "Future"/);
      assert.match(
        agent.current().messages.at(-1)!.text,
        /^1 test fails: Future\nNot finished: give testReasons for "Future"/,
      );
      assert.equal(agent.pending(), null);
      assert.equal(session.model.capture().read("tests"), undefined);
    } finally {
      session.dispose();
    }
  });

for (const request of ["a red finish", "a test change the creator asked for"] as const)
  test(`The player sees each red or changed test with the Agent's reason in the reply and in review: ${request}`, async () => {
    const { session } = fixture();
    const document = (tests: readonly unknown[]) =>
      JSON.stringify({ format: "monotio.agi.tests.v2", tests });
    const { DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
    const openDoor = { name: "Open door", room: 1, steps: [], expect: { score: 99 } };
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Creator tests", [
        {
          key: "logic:0",
          content: "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
        },
        { key: "view:0", content: DOT_EGO },
        { key: "logic:1", content: scoreRoom(0) },
        { key: "tests", content: document([openDoor, { name: "Lake start", room: 5, steps: [] }]) },
      ]),
      label: "Creator tests",
      origin: "guided",
      author: "creator",
    });
    const lakeStart = { test: "Lake start", reason: "room 5 was deleted, so it cannot start." };
    const testReasons =
      request === "a red finish"
        ? [{ test: "Open door", reason: "the score handler is not written yet." }, lakeStart]
        : [{ test: "Open door", reason: "it now expects score 0, as you asked." }, lakeStart];
    const edit =
      request === "a red finish"
        ? {
            id: "edit",
            name: "propose_changes",
            input: {
              label: "Blue room",
              changes: [{ key: "picture:1", content: "vis 1\nfill 1,1\nend\n" }],
            },
          }
        : {
            id: "edit",
            name: "write_game_tests",
            input: { mode: "merge", names: null, tests: [{ ...openDoor, expect: { score: 0 } }] },
          };
    let round = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults(entries) {
          for (const entry of entries)
            assert.equal(entry.result.success, true, JSON.stringify(entry.result));
        },
        async sendUserMessage() {
          return { toolCalls: [edit] };
        },
        async complete() {
          assert.equal(round++, 0, "a successful finish ends the turn");
          return { toolCalls: [{ id: "finish", name: "finish", input: { testReasons } }] };
        },
      }),
    });
    agent.autoApprove = request !== "a red finish";
    try {
      await agent.send(
        request === "a red finish"
          ? "Paint the room blue"
          : 'Update "Open door" to expect score 0. I approve changing this expectation.',
      );
      // Tests run as Apply would leave them: the requested expectation passes.
      const reasons =
        request === "a red finish"
          ? "- Open door: the score handler is not written yet.\n- Lake start: room 5 was deleted, so it cannot start."
          : "- Lake start: room 5 was deleted, so it cannot start.\n- Open door: it now expects score 0, as you asked.";
      const status =
        request === "a red finish"
          ? "2 tests fail: Open door, Lake start"
          : "1 test fails: Lake start";
      const message = agent.current().messages.at(-1)!;
      assert.ok(agent.pending(), "the change waits for the creator's Apply");
      assert.equal(message.testReport, `${status}\n${reasons}`);
      assert.ok(
        message.text.startsWith(`${status}\n${reasons}\n\n`),
        `reply shows the reasons under the status line: ${message.text}`,
      );
      if (request !== "a red finish") {
        const review = agent.pending()!;
        assert.deepEqual(
          gameTestReviewChanges(
            review.proposal.base.read("tests")?.content,
            review.proposal.documents()["tests"],
            PROFILES["2.936"]!,
          ).map(({ line }) => line),
          ['Changed expectation of "Open door"'],
        );
      }
    } finally {
      session.dispose();
    }
  });

for (const tool of ["write_game_tests", "propose_changes"] as const)
  for (const change of ["delete", "expectation", "steps"] as const)
    test(`Only the creator changes existing tests: Auto-approve retains ${tool} ${change} for explicit review`, async () => {
      const { session } = fixture();
      const base = { name: "Open door", room: 1, steps: [], expect: { score: 99 } };
      const document = (tests: readonly unknown[]) =>
        JSON.stringify({ format: "monotio.agi.tests.v2", tests });
      await session.submit({
        proposal: session.model.propose(session.model.capture(), "Creator test", [
          { key: "logic:1", content: "return;" },
          { key: "tests", content: document([base]) },
        ]),
        label: "Creator test",
        origin: "guided",
        author: "creator",
      });
      const candidate =
        change === "delete"
          ? []
          : [
              {
                ...base,
                ...(change === "expectation"
                  ? { expect: { score: 0 } }
                  : { steps: [{ action: "wait", ticks: 2 }] }),
              },
            ];
      let round = 0;
      const input =
        tool === "propose_changes"
          ? {
              label: "Update tests",
              changes: [{ key: "tests", content: document(candidate) }],
            }
          : change === "delete"
            ? { mode: "remove", names: ["Open door"], tests: null }
            : { mode: "merge", names: null, tests: candidate };
      const agent = createWorkspaceAgent({
        session,
        profileId: "2.936",
        config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
        conversation: () => ({
          setAvailableTools() {},
          getTranscript: () => [],
          appendToolResults() {},
          async sendUserMessage() {
            return { toolCalls: [{ id: "edit", name: tool, input }] };
          },
          async complete() {
            return round++ === 0
              ? {
                  toolCalls: [
                    {
                      id: "finish",
                      name: "finish",
                      input: {
                        testReasons: [
                          { test: "Open door", reason: "the score needs implementation." },
                        ],
                      },
                    },
                  ],
                }
              : {
                  text: "Open door stays red because the score needs implementation.",
                  toolCalls: [],
                };
          },
        }),
      });
      agent.autoApprove = true;
      try {
        const before = session.model.capture().read("tests")!.content;
        const cursor = session.history.capture().cursor;
        await agent.send("Propose test edits");
        assert.ok(agent.pending(), "existing-test changes require the creator's Apply");
        // Review lists the reason even when no test is left to give a status line.
        assert.match(
          agent.current().messages.at(-1)!.testReport ?? "",
          /^(1 test (passes\.|fails: Open door)\n)?- Open door: the score needs implementation\.$/,
        );
        assert.equal(session.model.capture().read("tests")!.content, before);
        assert.equal(session.history.capture().cursor, cursor);
        await agent.approve();
        assert.notEqual(session.history.capture().cursor, cursor);
        const committed = session.model.capture().read("tests")?.content;
        if (change === "delete") assert.equal(JSON.parse(String(committed)).tests.length, 0);
        else assert.notEqual(committed, before);
      } finally {
        session.dispose();
      }
    });

for (const timing of ["before approval", "inside queue"] as const)
  test(`Only the creator changes tests: Auto-approve keeps a late same-name test collision pending (${timing})`, async () => {
    const { session } = fixture();
    const document = (room: number) =>
      JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: [{ name: "Future", room, steps: [] }],
      });
    const submit = session.submit;
    let collided = false;
    const collide = async () => {
      if (collided) return;
      collided = true;
      await submit({
        proposal: session.model.propose(session.model.capture(), "Creator tests", [
          { key: "tests", content: document(9) },
        ]),
        label: "Creator tests",
        origin: "guided",
        author: "creator",
      });
    };
    let rounds = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      ...(timing === "before approval" ? { beforeApprove: collide } : {}),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "test",
                name: "write_game_tests",
                input: {
                  mode: "merge",
                  names: null,
                  tests: [{ name: "Future", room: 5, steps: [] }],
                },
              },
            ],
          };
        },
        async complete() {
          return rounds++ === 0
            ? {
                toolCalls: [
                  {
                    id: "finish",
                    name: "finish",
                    input: {
                      testReasons: [{ test: "Future", reason: "its room has not been built." }],
                    },
                  },
                ],
              }
            : { text: "Future stays red because its room has not been built.", toolCalls: [] };
        },
      }),
    });
    agent.autoApprove = true;
    if (timing === "inside queue")
      session.submit = async (edit) => {
        await collide();
        return submit(edit);
      };
    try {
      await agent.send("Write a future test");
      assert.ok(agent.pending(), "a late collision still needs creator Apply");
      assert.equal(session.model.capture().read("tests")!.content, document(9));
      assert.doesNotMatch(agent.current().messages.at(-1)!.text, /Applied automatically/);
      // Apply without the comparison on screen refuses, however often it is chosen.
      for (let click = 0; click < 2; click++)
        await assert.rejects(agent.approve(), /A test in this review changed/);
      assert.equal(session.model.capture().read("tests")!.content, document(9));
      await agent.approve(undefined, { shownTests: agent.pending()!.tests()!.touched });
      assert.equal(
        JSON.parse(String(session.model.capture().read("tests")!.content)).tests[0].room,
        5,
      );
    } finally {
      session.dispose();
    }
  });

/** An Agent turn that offers test changes for the creator's review (no Auto-approve). */
async function reviewedTestChange(
  session: ReturnType<typeof fixture>["session"],
  input: Record<string, unknown>,
  beforeApprove?: () => Promise<void>,
) {
  let rounds = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    ...(beforeApprove ? { beforeApprove } : {}),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      async sendUserMessage() {
        return { toolCalls: [{ id: "test", name: "write_game_tests", input }] };
      },
      async complete() {
        return rounds++ === 0
          ? {
              toolCalls: [
                {
                  id: "finish",
                  name: "finish",
                  input: { testReasons: [{ test: "Future", reason: "its room is not built." }] },
                },
              ],
            }
          : { text: "Future stays red because its room is not built.", toolCalls: [] };
      },
    }),
  });
  await agent.send("Write tests");
  assert.ok(agent.pending(), "the test change waits for the creator's Apply");
  return agent;
}
const testsDocument = (tests: readonly unknown[]) =>
  JSON.stringify({ format: "monotio.agi.tests.v2", tests });
const creatorSavesTests = (
  session: ReturnType<typeof fixture>["session"],
  tests: readonly unknown[],
) =>
  session.submit({
    proposal: session.model.propose(session.model.capture(), "Creator tests", [
      { key: "tests", content: testsDocument(tests) },
    ]),
    label: "Creator tests",
    origin: "guided",
    author: "creator",
  });
const futureRoom5 = { mode: "merge", names: null, tests: [{ name: "Future", room: 5, steps: [] }] };
const roomOf = (content: unknown, name: string) =>
  JSON.parse(String(content)).tests.find((test: { name: string }) => test.name === name)?.room;

test("Review shows what Apply does: a late same-name test is replaced, not added", async () => {
  const { session } = fixture();
  try {
    const agent = await reviewedTestChange(session, futureRoom5);
    await creatorSavesTests(session, [{ name: "Future", room: 9, steps: [] }]);
    const shown = agent.pending()!.tests()!;
    assert.equal(roomOf(shown.before, "Future"), 9);
    assert.equal(roomOf(shown.after, "Future"), 5);
    assert.deepEqual(
      gameTestReviewChanges(shown.before, shown.after, PROFILES["2.936"]!).map(({ line }) => line),
      ['Changed test "Future"'],
    );
    await agent.approve(undefined, { shownTests: shown.touched });
    assert.equal(session.model.capture().read("tests")!.content, shown.after);
  } finally {
    session.dispose();
  }
});

test("Apply commits the comparison the creator saw: a touched test changed since is shown again first", async () => {
  const { session } = fixture();
  try {
    const agent = await reviewedTestChange(session, futureRoom5);
    const seen = agent.pending()!.tests()!.touched;
    await creatorSavesTests(session, [{ name: "Future", room: 9, steps: [] }]);
    await assert.rejects(
      agent.approve(undefined, { shownTests: seen }),
      /A test in this review changed\. Check the Tests comparison again, then choose Apply\./,
    );
    // A second Apply without the comparison refuses too.
    await assert.rejects(agent.approve(), /A test in this review changed/);
    assert.equal(roomOf(session.model.capture().read("tests")!.content, "Future"), 9);
    assert.ok(agent.pending(), "the proposal stays pending");
    const refreshed = agent.pending()!.tests()!;
    assert.equal(roomOf(refreshed.before, "Future"), 9);
    await agent.approve(undefined, { shownTests: refreshed.touched });
    assert.equal(session.model.capture().read("tests")!.content, refreshed.after);
  } finally {
    session.dispose();
  }
});

test("A touched test that changes while Apply is in flight is shown before it is overwritten", async () => {
  const { session } = fixture();
  try {
    let collided = false;
    const agent = await reviewedTestChange(session, futureRoom5, async () => {
      if (collided) return;
      collided = true;
      await creatorSavesTests(session, [{ name: "Future", room: 9, steps: [] }]);
    });
    const seen = agent.pending()!.tests()!.touched;
    await assert.rejects(
      agent.approve(undefined, { shownTests: seen }),
      /A test in this review changed/,
    );
    assert.equal(roomOf(session.model.capture().read("tests")!.content, "Future"), 9);
    assert.ok(agent.pending(), "the proposal stays pending");
    await agent.approve(undefined, { shownTests: agent.pending()!.tests()!.touched });
    assert.equal(roomOf(session.model.capture().read("tests")!.content, "Future"), 5);
  } finally {
    session.dispose();
  }
});

test("An unrelated test the creator adds meanwhile survives Apply without a new review", async () => {
  const { session } = fixture();
  try {
    const agent = await reviewedTestChange(session, futureRoom5);
    const seen = agent.pending()!.tests()!.touched;
    await creatorSavesTests(session, [{ name: "Lake", room: 2, steps: [] }]);
    await agent.approve(undefined, { shownTests: seen });
    const committed = session.model.capture().read("tests")!.content;
    assert.equal(roomOf(committed, "Lake"), 2);
    assert.equal(roomOf(committed, "Future"), 5);
    assert.equal(agent.pending(), null);
  } finally {
    session.dispose();
  }
});

for (const mode of ["merge", "remove"] as const)
  test(`Review describes a touched test the creator deleted: ${mode === "merge" ? "the change re-adds it" : "nothing is left to delete"}`, async () => {
    const { session } = fixture();
    try {
      const door = { name: "Future", room: 1, steps: [], expect: { score: 99 } };
      await creatorSavesTests(session, [door]);
      const agent = await reviewedTestChange(
        session,
        mode === "merge"
          ? { mode, names: null, tests: [{ ...door, expect: { score: 0 } }] }
          : { mode, names: ["Future"], tests: null },
      );
      await creatorSavesTests(session, []);
      const shown = agent.pending()!.tests()!;
      assert.deepEqual(
        gameTestReviewChanges(shown.before, shown.after, PROFILES["2.936"]!).map(
          ({ line }) => line,
        ),
        mode === "merge" ? ['Added test "Future"'] : [],
      );
      await agent.approve(undefined, { shownTests: shown.touched });
      const committed = session.model.capture().read("tests")!.content;
      assert.equal(roomOf(committed, "Future"), mode === "merge" ? 1 : undefined);
    } finally {
      session.dispose();
    }
  });

const scoreRoom = (score: number) =>
  `if (isset(f5)) { assignn(v10,1); load.pic(v10); draw.pic(v10); show.pic(); load.view(0); animate.obj(0); set.view(0,0); position(0,80,120); draw(0); accept.input(); } assignn(v3,${score}); return;`;

for (const fixes of [true, false])
  test(`Agent handover tests the pending proposal: ${fixes ? "a proposed fix passes" : "a proposed regression stays red without aborting the conversation"}`, async () => {
    const { session } = fixture();
    const { DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Creator test", [
        {
          key: "logic:0",
          content: "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
        },
        { key: "view:0", content: DOT_EGO },
        { key: "logic:1", content: fixes ? scoreRoom(0) : scoreRoom(5) },
        {
          key: "tests",
          content: JSON.stringify({
            format: "monotio.agi.tests.v2",
            tests: [
              {
                name: "Score test",
                room: 1,
                steps: [{ action: "wait", ticks: 1 }],
                expect: { score: 5 },
              },
            ],
          }),
        },
      ]),
      label: "Creator test",
      origin: "guided",
      author: "creator",
    });
    const results: {
      toolCallId: string;
      result: { success: boolean; message?: string | undefined; error?: string | undefined };
    }[] = [];
    let round = 0;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        async sendUserMessage() {
          return {
            toolCalls: [
              {
                id: "native-picture",
                name: "write_picture",
                input: { room: 1, source: "vis 3\nfill 0,0\nend\n" },
              },
              {
                id: "proposal",
                name: "propose_changes",
                input: {
                  label: "Update score",
                  changes: [{ key: "logic:1", content: fixes ? scoreRoom(5) : scoreRoom(0) }],
                },
              },
              { id: "run", name: "run_game_tests", input: { names: null } },
            ],
          };
        },
        appendToolResults(entries) {
          results.push(...entries);
        },
        async complete() {
          return round++ === 0
            ? { toolCalls: [{ id: "finish", name: "finish", input: { testReasons: null } }] }
            : { text: "Done", toolCalls: [] };
        },
      }),
    });
    try {
      await agent.send("Update the score");
      assert.equal(results.find((entry) => entry.toolCallId === "run")?.result.success, fixes);
      assert.equal(results.find((entry) => entry.toolCallId === "finish")?.result.success, fixes);
      if (fixes) {
        assert.match(agent.current().messages.at(-1)!.text, /^1 test passes\./);
        assert.equal(
          agent
            .pending()!
            .changes()
            .find((change) => change.key === "picture:1")!.content,
          "vis 3\nfill 0,0\nend\n",
          "handover retains native writes alongside pending proposals",
        );
      } else {
        assert.match(
          results.find((entry) => entry.toolCallId === "finish")?.result.error ?? "",
          /Not finished: give testReasons for "Score test"/,
        );
        assert.match(agent.error ?? "", /Not finished: give testReasons for "Score test"/);
        assert.match(
          agent.current().messages.at(-1)!.text,
          /Not finished: give testReasons for "Score test"/,
        );
        assert.equal(agent.pending(), null);
      }
    } finally {
      session.dispose();
    }
  });

test("Auto-approve commits a game proposal with red tests; only finish testReasons explain failures", async () => {
  const { session } = fixture();
  const { DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Creator test", [
      {
        key: "logic:0",
        content: "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
      },
      { key: "view:0", content: DOT_EGO },
      { key: "logic:1", content: scoreRoom(0) },
      {
        key: "tests",
        content: JSON.stringify({
          format: "monotio.agi.tests.v2",
          tests: [{ name: "Score test", room: 1, steps: [], expect: { score: 5 } }],
        }),
      },
    ]),
    label: "Creator test",
    origin: "guided",
    author: "creator",
  });
  const results: { toolCallId: string; result: { success: boolean } }[] = [];
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "proposal",
              name: "propose_changes",
              input: {
                label: "Update room",
                changes: [{ key: "picture:1", content: "vis 2\nfill 0,0\nend\n" }],
              },
            },
            {
              id: "finish",
              name: "finish",
              input: {
                testReasons: [{ test: "Score test", reason: "needs the score implementation." }],
              },
            },
          ],
        };
      },
      appendToolResults(entries) {
        results.push(...entries);
      },
      async complete() {
        throw new Error("Successful finish ends the provider turn: " + JSON.stringify(results));
      },
    }),
  });
  agent.autoApprove = true;
  try {
    await agent.send("Recolor the room");
    assert.equal(results.find((entry) => entry.toolCallId === "proposal")?.result.success, true);
    assert.equal(results.find((entry) => entry.toolCallId === "finish")?.result.success, true);
    assert.equal(session.model.capture().read("picture:1")!.content, "vis 2\nfill 0,0\nend\n");
    assert.match(agent.current().messages.at(-1)!.text, /^1 test fails: Score test/);
  } finally {
    session.dispose();
  }
});

for (const creatorAction of ["partial approval", "save a red test"] as const)
  test(`Creator actions never rerun the Agent finish check: ${creatorAction}`, async () => {
    const { session } = fixture();
    const { DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
    const document = (names: readonly string[]) =>
      JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: names.map((name) => ({
          name,
          room: 1,
          steps: [{ action: "wait", ticks: 1 }],
          expect: { score: name === "Score test" ? 5 : 9 },
        })),
      });
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Creator test", [
        {
          key: "logic:0",
          content: "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
        },
        { key: "view:0", content: DOT_EGO },
        { key: "logic:1", content: scoreRoom(0) },
        { key: "tests", content: document(["Score test"]) },
      ]),
      label: "Creator test",
      origin: "guided",
      author: "creator",
    });
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults(entries) {
          for (const entry of entries)
            assert.equal(entry.result.success, true, JSON.stringify(entry));
        },
        async sendUserMessage() {
          return {
            toolCalls: [
              { id: "logic", name: "write_logic", input: { room: 1, source: scoreRoom(5) } },
              {
                id: "picture",
                name: "write_picture",
                input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
              },
              { id: "finish", name: "finish", input: { testReasons: null } },
            ],
          };
        },
        async complete() {
          throw new Error("Successful finish ends the provider turn");
        },
      }),
    });
    try {
      await agent.send("Fix score and recolor");
      assert.match(agent.current().messages.at(-1)!.text, /^1 test passes\./);
      if (creatorAction === "save a red test")
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Creator adds a test", [
            { key: "tests", content: document(["Score test", "Treasure"]) },
          ]),
          label: "Creator adds a test",
          origin: "guided",
          author: "creator",
        });
      await agent.approve(creatorAction === "partial approval" ? ["picture:1"] : undefined);
      assert.equal(session.model.capture().read("picture:1")!.content, "vis 2\nfill 0,0\nend\n");
      assert.equal(
        session.model.capture().read("logic:1")!.content,
        creatorAction === "partial approval" ? scoreRoom(0) : scoreRoom(5),
      );
      assert.match(agent.current().messages.at(-1)!.text, /^1 test passes\./);
      assert.equal(agent.pending(), null);
    } finally {
      session.dispose();
    }
  });

test("Only the creator edits existing tests: Auto-approve reviews a changed original name re-added after creator deletion", async () => {
  const { session } = fixture();
  const document = (tests: readonly unknown[]) =>
    JSON.stringify({ format: "monotio.agi.tests.v2", tests });
  await session.submit({
    proposal: session.model.propose(session.model.capture(), "Creator test", [
      { key: "tests", content: document([{ name: "Future", room: 1, steps: [] }]) },
    ]),
    label: "Creator test",
    author: "creator",
    origin: "guided",
  });
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults() {},
      async sendUserMessage() {
        return {
          toolCalls: [
            {
              id: "change",
              name: "write_game_tests",
              input: {
                mode: "merge",
                names: null,
                tests: [{ name: "Future", room: 5, steps: [] }],
              },
            },
          ],
        };
      },
      async complete() {
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Creator removes test", [
            { key: "tests", content: document([]) },
          ]),
          label: "Creator removes test",
          author: "creator",
          origin: "guided",
        });
        return {
          toolCalls: [
            {
              id: "finish",
              name: "finish",
              input: { testReasons: [{ test: "Future", reason: "needs room 5." }] },
            },
          ],
        };
      },
    }),
  });
  agent.autoApprove = true;
  try {
    await agent.send("Change Future");
    assert.ok(agent.pending());
    assert.equal(session.model.capture().read("tests")!.content, document([]));
    await agent.approve(undefined, { shownTests: agent.pending()!.tests()!.touched });
    assert.equal(
      JSON.parse(String(session.model.capture().read("tests")!.content)).tests[0].room,
      5,
    );
  } finally {
    session.dispose();
  }
});

for (const outcome of ["named red", "unnamed red", "green", "formatted unnamed red"] as const)
  test(`Questions keep their answer without a handover: ${outcome}`, async () => {
    const { session } = fixture();
    const { DOT_EGO } = await import("../../test/studioAgentFixtures.ts");
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Creator test", [
        {
          key: "logic:0",
          content: "if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;",
        },
        { key: "logic:1", content: scoreRoom(0) },
        { key: "view:0", content: DOT_EGO },
        {
          key: "tests",
          content: JSON.stringify({
            format: "monotio.agi.tests.v2",
            tests: [
              {
                name: "Score test",
                room: 1,
                steps: [],
                expect: { score: outcome === "green" ? 0 : 5 },
              },
            ],
          }),
        },
      ]),
      label: "Creator test",
      origin: "guided",
      author: "creator",
    });
    const cursor = session.history.capture().cursor;
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults() {},
        async sendUserMessage() {
          return {
            text: outcome === "named red" ? "Score test needs the score implementation." : "Done",
            toolCalls: [],
          };
        },
        async complete() {
          throw new Error("No provider follow-up needed");
        },
      }),
    });
    try {
      if (outcome === "formatted unnamed red")
        await agent.submit({
          instruction: "Finish without edits",
          mode: "create",
          formatReply: () => ({ text: "Changes complete", context: "Formatted task" }),
        });
      else await agent.send("Finish without edits");
      assert.equal(session.history.capture().cursor, cursor);
      assert.equal(agent.pending(), null);
      assert.equal(agent.error ?? "", "");
      assert.equal(
        agent.current().messages.at(-1)!.text,
        outcome === "formatted unnamed red"
          ? "Changes complete"
          : outcome === "named red"
            ? "Score test needs the score implementation."
            : "Done",
      );
    } finally {
      session.dispose();
    }
  });

for (const path of ["answer", "untouched plan", "read tests", "echo tests", "finish"] as const)
  test(`a question that changes nothing gets its answer: ${path}`, async () => {
    const { session } = fixture();
    const tests = JSON.stringify({
      format: "monotio.agi.tests.v2",
      tests: [{ name: "Score test", room: 5, steps: [] }],
    });
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Creator test", [
        { key: "tests", content: tests },
        { key: "logic:1", content: "return;" },
        ...(path === "untouched plan"
          ? [
              {
                key: "world",
                content: JSON.stringify({
                  rooms: { "1": { title: "Kitchen", description: "", exits: { north: 2 } } },
                  facts: {},
                  quests: {},
                }),
              },
            ]
          : []),
      ]),
      label: "Creator test",
      origin: "guided",
      author: "creator",
    });
    const cursor = session.history.capture().cursor;
    const documents = session.model.capture().documents();
    const answer = "Room 1 is the kitchen...";
    const calls =
      path === "read tests"
        ? [{ id: "read", name: "read_game_tests", input: { names: null, offset: null } }]
        : path === "echo tests"
          ? [
              {
                id: "echo",
                name: "propose_changes",
                input: {
                  label: "Echo",
                  changes: [{ key: "tests", content: JSON.stringify(JSON.parse(tests), null, 2) }],
                },
              },
            ]
          : path === "finish"
            ? [{ id: "finish", name: "finish", input: { testReasons: null } }]
            : [];
    const agent = createWorkspaceAgent({
      session,
      profileId: "2.936",
      config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
      conversation: () => ({
        setAvailableTools() {},
        getTranscript: () => [],
        appendToolResults(entries) {
          for (const entry of entries)
            assert.equal(entry.result.success, true, JSON.stringify(entry));
        },
        async sendUserMessage() {
          return { text: answer, toolCalls: calls };
        },
        async complete() {
          return { text: answer, toolCalls: [] };
        },
      }),
    });
    try {
      await agent.send("What is room 1?");
      assert.equal(agent.current().messages.at(-1)!.text, answer);
      assert.equal(agent.error, "");
      assert.equal(session.history.capture().cursor, cursor);
      assert.deepEqual(session.model.capture().documents(), documents);
    } finally {
      session.dispose();
    }
  });

test("newChat, resume, and deleteChat clear a previous turn's error", async () => {
  const { session } = fixture();
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "offline-stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        throw new Error("Simulated provider failure.");
      },
      appendToolResults() {},
      async complete() {
        return { text: "", toolCalls: [] };
      },
    }),
  });
  try {
    const firstId = agent.current().id;
    await assert.rejects(agent.ask("Trigger failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.newChat();
    assert.equal(agent.error, "", "newChat clears the error from the prior chat");

    await assert.rejects(agent.ask("Trigger second failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.resume(firstId);
    assert.equal(agent.error, "", "resume clears the error from the prior chat");

    await assert.rejects(agent.ask("Trigger third failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.deleteChat(firstId);
    assert.notEqual(agent.current().id, firstId);
    assert.equal(agent.error, "", "deleteChat clears the error when removing the active chat");
  } finally {
    session.dispose();
  }
});

test("manual approve is refused while a follow-up edit turn is still running", async () => {
  const { session } = fixture();
  let releaseSecondTurn!: () => void;
  let calls = 0;
  const agent = createWorkspaceAgent({
    session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "offline-stub", apiKey: "" }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      async sendUserMessage() {
        calls++;
        if (calls === 1) {
          return {
            text: "First change ready.",
            toolCalls: [
              {
                id: "w1",
                name: "write_logic",
                input: { room: 1, source: 'if (said("look")) { print("Bright room."); } return;' },
              },
              { id: "f1", name: "finish", input: { testReasons: null } },
            ],
          };
        }
        await new Promise<void>((resolve) => {
          releaseSecondTurn = resolve;
        });
        return { text: "Answered.", toolCalls: [] };
      },
      appendToolResults() {},
      async complete() {
        return { text: "First change ready.", toolCalls: [] };
      },
    }),
  });
  try {
    await agent.send("Make look say Bright room");
    assert.ok(agent.pending(), "first turn leaves a pending proposal");

    const followUp = agent.send("Also check the door");
    await Promise.resolve();
    assert.equal(agent.busy, true);
    await agent.approve();
    assert.ok(agent.pending(), "manual approve must leave pending proposal unapplied while busy");

    releaseSecondTurn();
    await followUp;
    assert.equal(agent.busy, false);
    await agent.approve();
    assert.equal(agent.pending(), null, "manual approve applies once the turn settles");
  } finally {
    session.dispose();
  }
});
