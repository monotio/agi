import { installIndexedDbFixture } from "./indexedDbFixture.ts";
const draftRecords = installIndexedDbFixture();
import { AgentRun } from "../src/agent/agentRun.ts";
import { MODEL_CAPABILITIES } from "../../src/agent/modelEffort.ts";
import { providerSse } from "../../test/provider-stream.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { borrowWorkspaceAgent, createWorkspaceAgent } from "../src/agent/workspaceAgent.ts";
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
import { createContainer, openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type { UnifiedConversation, LlmTurnResult } from "../src/agent/llmClient.ts";
import { LlmRefusalError } from "../src/agent/llmClient.ts";
import type { AgentToolResult } from "../../src/agent/agentState.ts";
import type { AgentImageGenerator } from "../../src/agent/imageGenTools.ts";
import { gameTestReviewLines } from "../../src/agent/gameTestReview.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { capturedResourceDocuments } from "../src/agent/agentResultPreview.ts";
import { computeResourceRevision } from "../../src/authoring/resourceRevision.ts";
import { wordsTaskReply } from "../src/studio/workspace/wordsPrompts.ts";
import { validateTranscript } from "../../src/agent/transcript.ts";

let seq = 0;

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

for (const end of ["disconnect", "refusal", "empty", "bare finish"] as const) {
  test(`A failed late revision preserves the validated proposal for manual review (${end})`, async () => {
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
          if (end === "bare finish" && ++completions === 1)
            return {
              text: "Follow-up answer: The sign says Green.",
              toolCalls: [{ ...finish, id: "bare" }],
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
        ...(end === "bare finish" ? ["bare:false"] : []),
      ]);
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

for (const mode of ["review", "auto"] as const) {
  for (const scenario of [
    "inspect before finish",
    "unrelated edit",
    "lost reply",
    "incomplete repair",
    "repair",
    "corrected answer",
    "answer after a later edit",
    "no answer after a later edit",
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
      const words = '[["look",1],["sign",2]]';
      const earlierAnswer = "The sign stands at the path entrance.";
      const abandonedAnswer = "The sign says Green.";
      const laterEdit = scenario.endsWith("after a later edit");
      let requestedAnswerOnly = false;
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
          changes: [
            { key: "logic:0", content: "invalid(); return;" },
            ...(scenario === "incomplete repair" || scenario === "repair"
              ? [{ key: "words", content: scenario === "repair" ? '[["look",1]]' : words }]
              : []),
          ],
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
          async sendUserMessage(_text, _images, options) {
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
            if (laterEdit) {
              if (requests === 2)
                return {
                  text: `Follow-up answer: ${abandonedAnswer}`,
                  toolCalls: [
                    { id: "green", name: "write_logic", input: { room: 0, source: green } },
                  ],
                };
              requestedAnswerOnly = options?.textOnly === true;
              return {
                text: scenario === "answer after a later edit" ? "The sign says Yellow." : "",
                toolCalls: [],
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
            if (laterEdit)
              return {
                toolCalls: [
                  { id: "yellow", name: "write_logic", input: { room: 0, source: yellow } },
                  { ...finish, id: "yellow-finish" },
                ],
              };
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
            if (scenario === "repair" || scenario === "incomplete repair") {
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
            if (completions === 1)
              return {
                text: `Follow-up answer: ${abandonedAnswer}`,
                toolCalls: [{ ...finish, id: "bare" }],
              };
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
        const manuallyReview =
          scenario === "unrelated edit" ||
          scenario === "lost reply" ||
          scenario === "incomplete repair" ||
          scenario === "no answer after a later edit";
        const source =
          scenario === "repair"
            ? green
            : laterEdit || scenario === "withdraw and start over" || scenario === "corrected answer"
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
        } else if (laterEdit) {
          assert.equal(results["yellow-finish"]?.success, true);
          assert.equal(requestedAnswerOnly, true);
          assert.doesNotMatch(reply.text, /The sign says Green/);
          assert.match(
            reply.text,
            scenario === "answer after a later edit"
              ? /The sign says Yellow/
              : /follow-up.*unanswered/i,
          );
          if (agent.pending()) await agent.approve();
          assert.equal(session.model.capture().read("logic:0")?.content, yellow);
          assert.doesNotMatch(
            agent.current().messages.find((message) => message.id === reply.id)?.text ?? "",
            /The sign says Green/,
          );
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
          if (scenario === "unrelated edit") {
            assert.equal(results["picture"]?.success, true);
            assert.equal(results["bare"]?.success, false);
          } else if (scenario === "lost reply") {
            assert.ok(reply.text.includes(earlierAnswer));
          } else {
            assert.equal(results["repair"]?.success, true);
            assert.equal(results["repaired"]?.success, false);
          }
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
  const green = 'print("Green"); return;';
  const picture = "vis 2\nfill 0,0\nend\n";
  try {
    const { agent, results } = await runArtFollowup({
      session,
      initial: [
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
      ],
      followup: [],
      followupText: "The sign says Green.",
      retry: () => [],
    });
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
    session.dispose();
  }
});

async function runArtFollowup(options: {
  session: ReturnType<typeof fixture>["session"];
  initial: LlmTurnResult["toolCalls"];
  followup: LlmTurnResult["toolCalls"];
  followupText?: string;
  retry: (results: Record<string, AgentToolResult>) => LlmTurnResult["toolCalls"];
  refine?: ((results: Record<string, AgentToolResult>) => LlmTurnResult["toolCalls"]) | undefined;
  imageGenerator?: AgentImageGenerator;
  autoApprove?: boolean;
  finishReasons?: Record<string, string>[];
}) {
  const initial = Promise.withResolvers<void>();
  const finish = { name: "finish", input: { testReasons: options.finishReasons ?? [] } };
  const results: Record<string, AgentToolResult> = {};
  let requests = 0;
  let completions = 0;
  const agent = createWorkspaceAgent({
    session: options.session,
    profileId: "2.936",
    config: () => ({ provider: "stub", model: "stub", apiKey: "" }),
    runtime: () => ({ imageGenerator: options.imageGenerator }),
    conversation: () => ({
      setAvailableTools() {},
      getTranscript: () => [],
      appendToolResults(entries) {
        for (const { toolCallId, result } of entries) results[toolCallId] = result;
      },
      async sendUserMessage(_text, _images, requestOptions) {
        if (requestOptions?.textOnly && options.refine) {
          assert.equal(results["revised-finish"]?.success, true);
          return { text: "The art is ready.", toolCalls: [] };
        }
        if (++requests === 2)
          return {
            toolCalls: options.followup,
            ...(options.followupText ? { text: options.followupText } : {}),
          };
        assert.equal(requests, 1);
        await initial.promise;
        return { toolCalls: [...options.initial, { id: "initial-finish", ...finish }] };
      },
      async complete() {
        if (++completions === 2 && options.refine) return { toolCalls: options.refine(results) };
        if (completions === 3 && options.refine)
          return { toolCalls: [{ id: "revised-finish", ...finish }] };
        if (completions !== 1) return { toolCalls: [] };
        return {
          text: "Follow-up answer: The art is ready.",
          toolCalls: [
            ...options.retry(results),
            ...(options.refine ? [] : [{ id: "revised-finish", ...finish }]),
          ],
        };
      },
    }),
  });
  agent.autoApprove = options.autoApprove ?? false;
  const running = agent.send("Add artwork and a hint");
  agent.steer("Revise the art");
  initial.resolve();
  await running;
  assert.equal(results["initial-finish"]?.success, true, results["initial-finish"]?.error);
  return { agent, results };
}

for (const scenario of [
  "new test",
  "existing test",
  "echoed test definition",
  "unrelated test",
  "one of two names",
  "replacement",
  "replacement with an unrelated test",
  "merge after a failed replacement",
  "remove",
  "merge after a failed removal",
] as const) {
  test(`A failed game-test write needs a matching repair (${scenario})`, async () => {
    const { session } = fixture();
    const testInput = {
      name: "Opening",
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: [],
      expect: null,
      cycleBudget: null,
      rngVersion: null,
      setup: null,
    };
    const replacing = scenario.includes("replacement");
    const removing = scenario === "remove" || scenario === "merge after a failed removal";
    const existing =
      removing || scenario === "existing test" || scenario === "echoed test definition";
    const write = (id: string, mode: string, tests: unknown, names: string[] | null = null) => ({
      id,
      name: "write_game_tests",
      input: { mode, names, tests },
    });
    const rejection = removing
      ? write("bad-test", "remove", null, ["Opening", "Missing"])
      : write("bad-test", replacing ? "replace" : "merge", [
          testInput,
          testInput,
          ...(scenario === "one of two names" ? [{ ...testInput, name: "Second" }] : []),
        ]);
    const updated =
      scenario === "echoed test definition"
        ? testInput
        : { ...testInput, steps: [{ action: "wait", ticks: 2 }] };
    const retry =
      scenario === "remove"
        ? write("retry-test", "remove", null, ["Opening"])
        : write("retry-test", scenario.startsWith("replacement") ? "replace" : "merge", [
            scenario.includes("unrelated test") ? { ...updated, name: "Another" } : updated,
          ]);
    try {
      if (existing) await creatorSavesTests(session, [testInput]);
      const { agent, results } = await runArtFollowup({
        session,
        autoApprove: existing,
        finishReasons: [{ test: "Opening", reason: "Its room is still being built." }],
        initial: [
          { id: "logic", name: "write_logic", input: { room: 0, source: 'print("Hi"); return;' } },
        ],
        followup: [rejection],
        retry: () => [
          retry,
          {
            id: "read-tests",
            name: "read_document",
            input: { key: "tests", offset: null, limit: null },
          },
        ],
      });
      assert.match(
        results["bad-test"]?.error ?? "",
        removing ? /No game test named/ : /Duplicate test name/,
      );
      assert.equal(results["retry-test"]?.success, true, results["retry-test"]?.error);
      assert.equal(results["read-tests"]?.success, true, results["read-tests"]?.error);
      const page = results["read-tests"]?.message ?? "";
      assert.deepEqual(
        JSON.parse(page.slice(page.indexOf("\n") + 1)).tests.map(
          ({ name }: { name: string }) => name,
        ),
        scenario === "remove" ? [] : [scenario.includes("unrelated test") ? "Another" : "Opening"],
      );
      const repaired = ["new test", "existing test", "replacement", "remove"].includes(scenario);
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      const review = agent.pending();
      assert.ok(review);
      assert.equal(
        review.changes().some(({ key }) => key === "tests"),
        repaired,
      );
      if (existing)
        assert.equal(roomOf(session.model.capture().read("tests")?.content, "Opening"), 1);
      if (scenario === "existing test") {
        const shown = review.tests()!.touched;
        await creatorSavesTests(session, [{ ...testInput, room: 9 }]);
        await assert.rejects(
          agent.approve(undefined, { shownTests: shown }),
          /A test in this review changed/,
        );
        assert.equal(roomOf(session.model.capture().read("tests")?.content, "Opening"), 9);
        await agent.approve(undefined, { shownTests: agent.pending()!.tests()!.touched });
        assert.equal(roomOf(session.model.capture().read("tests")?.content, "Opening"), 1);
      }
    } finally {
      session.dispose();
    }
  });
}

{
  const opening = { name: "Opening", room: 1, steps: [] };
  const arrival = { ...opening, name: "Arrival" };
  const changed = { ...opening, room: 2 };
  const added = { ...opening, name: "Lake" };
  const duplicate = [changed, arrival, changed];
  const write = (id: string, tests: readonly unknown[]) => ({
    id,
    name: "write_game_tests",
    input: { mode: "merge", names: null, tests },
  });
  for (const [scenario, requested, retry, expected] of [
    ["corrected batch", duplicate, [arrival, changed], changed],
    ["duplicate echoes and a new test", [arrival, added, arrival], [added, arrival], added],
    ["invalid named entry", [{ ...changed, room: 0 }, arrival], [arrival, changed], changed],
    ["partial correction", [opening, changed, added, arrival], [opening, added], null],
    ["unrelated write", duplicate, [added], null],
    ["unchanged retry", duplicate, [opening, arrival], null],
  ] as const) {
    test(`Merging tests hands over the corrected definitions (${scenario})`, async () => {
      const { session } = fixture();
      try {
        await creatorSavesTests(session, [opening, { ...arrival, rngVersion: 1 }]);
        const { agent, results } = await runArtFollowup({
          session,
          finishReasons: [opening, arrival, added].map(({ name }) => ({
            test: name,
            reason: "Its room is still being built.",
          })),
          initial: [
            {
              id: "logic",
              name: "write_logic",
              input: { room: 0, source: 'print("Hi"); return;' },
            },
          ],
          followup: [write("bad", requested), write("again", [...requested].reverse())],
          retry: () => [write("retry", retry)],
        });
        for (const id of ["bad", "again"])
          assert.match(
            results[id]?.error ?? "",
            scenario === "invalid named entry" ? /room must/ : /Duplicate test name/,
          );
        assert.equal(results["retry"]?.success, true, results["retry"]?.error);
        assert.equal(
          results["revised-finish"]?.success,
          !!expected,
          results["revised-finish"]?.error,
        );
        const review = agent.pending();
        assert.ok(review);
        const content = review.changes().find(({ key }) => key === "tests")?.content;
        if (expected) {
          assert.equal(roomOf(content, expected.name), expected.room);
          assert.equal(
            JSON.parse(String(content)).tests.find(
              (entry: { name: string }) => entry.name === "Arrival",
            ).rngVersion,
            1,
          );
        } else assert.equal(content, undefined);
      } finally {
        session.dispose();
      }
    });
  }
}

for (const mode of ["merge", "replace"] as const) {
  for (const [scenario, first, between, second, final, complete] of [
    ["reverting an earlier repair", [2, 2], [2, 1], [3, 2], [1, 2], false],
    ["finishing both repairs", [2, 2], [2, 1], [3, 2], [3, 2], true],
    ["dropping the first required change", [2, 1], [2, 1], [2, 2], [1, 2], false],
    ["dropping the newly required change", [2, 1], [2, 1], [2, 2], [3, 1], false],
    ["keeping the first repair and completing the second", [2, 1], [2, 1], [2, 2], [2, 2], true],
    ["correcting both after alternating partial writes", [2, 2], [2, 1], [3, 1], [2, 2], true],
    [
      "restoring a previously echoed test after removal",
      [2, 1],
      "remove Arrival",
      [2, 1],
      [2, 1],
      true,
    ],
    ["correcting a previously echoed test", [2, 1], [1, 2], [2, 1], [2, 1], true],
    ["keeping a previously echoed test at its new baseline", [2, 1], [1, 2], [2, 1], [2, 2], false],
  ] as const) {
    test(`Repeated ${mode} failures keep the first baseline when ${scenario}`, async () => {
      const { session } = fixture();
      const rooms = ([opening, arrival]: readonly [number, number]) => [
        { name: "Opening", room: opening, steps: [] },
        { name: "Arrival", room: arrival, steps: [] },
      ];
      const write = (id: string, pair: readonly [number, number], duplicate = false) => {
        const tests = rooms(pair);
        if (duplicate) tests.push(tests[0]!);
        return { id, name: "write_game_tests", input: { mode, names: null, tests } };
      };
      const alternating = scenario === "correcting both after alternating partial writes";
      try {
        await creatorSavesTests(session, rooms([1, 1]));
        const { agent, results } = await runArtFollowup({
          session,
          initial: [
            {
              id: "logic",
              name: "write_logic",
              input: { room: 0, source: 'print("Hi"); return;' },
            },
          ],
          finishReasons: rooms([1, 1]).map(({ name }) => ({
            test: name,
            reason: "Its room is still being built.",
          })),
          followup: [
            write("first", first, true),
            between === "remove Arrival"
              ? {
                  id: "between",
                  name: "write_game_tests",
                  input: { mode: "remove", tests: null, names: ["Arrival"] },
                }
              : write("between", between),
            write("second", second, true),
            ...(alternating ? [write("repeated", second, true)] : []),
          ],
          retry: () => [...(alternating ? [write("partial", [1, 2])] : []), write("final", final)],
        });
        for (const id of alternating ? ["first", "second", "repeated"] : ["first", "second"])
          assert.match(results[id]?.error ?? "", /Duplicate test name/);
        for (const id of alternating ? ["between", "partial", "final"] : ["between", "final"])
          assert.equal(results[id]?.success, true, results[id]?.error);
        assert.equal(
          results["revised-finish"]?.success,
          complete,
          results["revised-finish"]?.error,
        );
        const review = agent.pending();
        assert.ok(review);
        const content = review.changes().find(({ key }) => key === "tests")?.content;
        if (complete) {
          assert.equal(roomOf(content, "Opening"), final[0]);
          assert.equal(roomOf(content, "Arrival"), final[1]);
        } else {
          assert.equal(content, undefined);
          assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
        }
      } finally {
        session.dispose();
      }
    });
  }
}

for (const [scenario, openingRoom, extraName, complete] of [
  ["only a later deletion", 1, "Unrelated", false],
  ["only the first definition", 2, "Temporary", false],
  ["both corrections", 2, "Unrelated", true],
] as const) {
  test(`A repeated replacement keeps a later required deletion (${scenario})`, async () => {
    const { session } = fixture();
    const opening = { name: "Opening", room: 1, steps: [] };
    const temporary = { ...opening, name: "Temporary" };
    const write = (id: string, tests: (typeof opening)[]) => ({
      id,
      name: "write_game_tests",
      input: { mode: "replace", names: null, tests },
    });
    try {
      await creatorSavesTests(session, [opening]);
      const { agent, results } = await runArtFollowup({
        session,
        initial: [
          { id: "logic", name: "write_logic", input: { room: 0, source: 'print("Hi"); return;' } },
        ],
        finishReasons: ["Opening", "Temporary", "Unrelated"].map((test) => ({
          test,
          reason: "Its room is still being built.",
        })),
        followup: [
          write("first", [opening, opening]),
          write("between", [opening, temporary]),
          write("second", [opening, opening]),
        ],
        retry: () => [
          write("final", [
            { ...opening, room: openingRoom },
            { ...opening, name: extraName },
          ]),
        ],
      });
      for (const id of ["first", "second"])
        assert.match(results[id]?.error ?? "", /Duplicate test name/);
      for (const id of ["between", "final"])
        assert.equal(results[id]?.success, true, results[id]?.error);
      assert.equal(results["revised-finish"]?.success, complete, results["revised-finish"]?.error);
      assert.equal(
        agent
          .pending()
          ?.changes()
          .some(({ key }) => key === "tests"),
        complete,
      );
    } finally {
      session.dispose();
    }
  });
}

for (const scenario of [
  "adds an unrelated test",
  "changes one of two requested definitions",
  "echoes a required change in a second failed batch",
  "omits a requested name",
  "retains an intended deletion",
  "fixes the changed definition alongside an echoed entry",
] as const) {
  test(`Replacing tests repairs the named definitions (${scenario})`, async () => {
    const { session } = fixture();
    const testInput = (name: string, ticks = 0) => ({
      name,
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: ticks ? [{ action: "wait", ticks }] : [],
      expect: null,
      cycleBudget: null,
      rngVersion: null,
      setup: null,
    });
    const original = testInput("Opening");
    const updated = testInput("Opening", 2);
    const echo = testInput("Echo");
    const retired = testInput("Retired");
    const unrelated = testInput("Unrelated");
    const needsNew = [
      "changes one of two requested definitions",
      "echoes a required change in a second failed batch",
      "omits a requested name",
    ].includes(scenario);
    const failedTests = [
      updated,
      updated,
      echo,
      ...(needsNew ? [testInput("Arrival", 3)] : []),
      ...(scenario === "adds an unrelated test" ? [retired] : []),
    ];
    const retryTests = {
      "adds an unrelated test": [original, echo, retired, unrelated],
      "changes one of two requested definitions": [original, echo, testInput("Arrival", 3)],
      "echoes a required change in a second failed batch": [
        original,
        echo,
        testInput("Arrival", 3),
      ],
      "omits a requested name": [updated, echo],
      "retains an intended deletion": [updated, echo, retired],
      "fixes the changed definition alongside an echoed entry": [updated, echo, unrelated],
    }[scenario];
    const replace = (id: string, tests: readonly ReturnType<typeof testInput>[]) => ({
      id,
      name: "write_game_tests",
      input: { mode: "replace", names: null, tests },
    });
    const repaired = scenario === "fixes the changed definition alongside an echoed entry";
    try {
      await creatorSavesTests(session, [original, echo, retired]);
      const { agent, results } = await runArtFollowup({
        session,
        autoApprove: true,
        finishReasons: [
          { test: "Opening", reason: "Its room is still being built." },
          { test: "Echo", reason: "Its room is still being built." },
          { test: "Retired", reason: "It is no longer needed." },
          { test: "Unrelated", reason: "Its room is still being built." },
          { test: "Arrival", reason: "Its room is still being built." },
        ],
        initial: [
          { id: "logic", name: "write_logic", input: { room: 0, source: 'print("Hi"); return;' } },
        ],
        followup: [
          replace("duplicate", failedTests),
          ...(scenario === "echoes a required change in a second failed batch"
            ? [replace("again", [echo, testInput("Arrival", 3), original, original])]
            : []),
        ],
        retry: () => [replace("replacement", retryTests)],
      });
      assert.match(results["duplicate"]?.error ?? "", /Duplicate test name/);
      if (scenario === "echoes a required change in a second failed batch")
        assert.match(results["again"]?.error ?? "", /Duplicate test name/);
      assert.equal(results["replacement"]?.success, true, results["replacement"]?.error);
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      const review = agent.pending();
      assert.ok(review);
      const changedTests = review.changes().find(({ key }) => key === "tests");
      if (repaired) {
        assert.ok(changedTests);
        const { tests } = JSON.parse(String(changedTests.content));
        assert.deepEqual(
          tests.map(({ name }: { name: string }) => name),
          retryTests.map(({ name }) => name),
        );
        assert.equal(tests[0].steps[0].ticks, 2);
      } else {
        assert.equal(changedTests, undefined);
        assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
      }
      assert.deepEqual(
        JSON.parse(String(session.model.capture().read("tests")?.content)).tests[0].steps,
        [],
      );
    } finally {
      session.dispose();
    }
  });
}

for (const retry of [
  "restore source",
  "delete instead",
  "edit after an unknown failure",
] as const) {
  test(`A PICTURE retry respects the failed operation (${retry})`, async () => {
    const { session, documents } = fixture();
    const write = (id: string, source: string) => ({
      id,
      name: "write_picture",
      input: { room: 1, source },
    });
    const unknown = retry === "edit after an unknown failure";
    const updated = "vis 2\nfill 0,0\nend\n";
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [write("initial", updated)],
        followup: [
          unknown
            ? {
                id: "rejected",
                name: "trace_an_image",
                input: { target: "picture:1", image: "0".repeat(64), opacity: 0.5 },
              }
            : write("rejected", "vis invalid\nend\n"),
        ],
        retry: () => [
          retry === "delete instead"
            ? {
                id: "retry",
                name: "propose_changes",
                input: { label: "Delete scene", changes: [{ key: "picture:1", content: null }] },
              }
            : write("retry", documents["picture:1"]),
        ],
      });
      assert.match(results["rejected"]?.error ?? "", unknown ? /image/i : /did not compile/i);
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      if (retry === "restore source") {
        assert.equal(results["revised-finish"]?.success, true, results["revised-finish"]?.error);
        assert.equal(agent.pending(), null);
      } else {
        assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
        assert.deepEqual(agent.pending()?.changes(), [{ key: "picture:1", content: updated }]);
      }
    } finally {
      session.dispose();
    }
  });
}

for (const retry of [
  "same loop",
  "different loop",
  "different VIEW",
  "same artwork",
  "one of two failed loops",
  "both failed loops",
  "whole VIEW",
  "in-place retry after failed replacement",
  "in-place retry after both scopes fail",
  "replacement with unchanged standing art",
  "whole VIEW source fallback",
  "whole VIEW source fallback with transparent standing art",
  "replacement with a placeholder loop",
] as const) {
  test(`A follow-up can finish only when generated art repairs the rejected VIEW loops (${retry})`, async () => {
    const { parseView } = await import("../../src/view/view.ts");
    const { session } = fixture();
    const source = 'print("Find the lantern."); return;';
    const art = {
      name: "generate_view_art",
      input: {
        num: 7,
        prompt: "A lantern",
        layout: "strip",
        cels: 1,
        height: 8,
        loop: 0,
        replace: false,
        mirrorOppositeLoop: false,
        transparent: true,
        quality: null,
      },
    };
    const artForLoop = (id: string, loop: number, num = 7, replace = false) => ({
      id,
      ...art,
      input: { ...art.input, loop, num, replace },
    });
    const twoFailures = retry === "one of two failed loops" || retry === "both failed loops";
    const bothScopes = retry === "in-place retry after both scopes fail";
    const sameStandingArt = retry === "replacement with unchanged standing art";
    const sourceFallback =
      retry === "whole VIEW source fallback" ||
      retry === "whole VIEW source fallback with transparent standing art";
    const replaceRetry = retry === "whole VIEW" || sameStandingArt;
    const failedReplacement =
      replaceRetry ||
      sourceFallback ||
      bothScopes ||
      retry === "in-place retry after failed replacement";
    const placeholderLoop = retry === "replacement with a placeholder loop";
    const failure = "Image generator busy";
    let generations = 0;
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [
          artForLoop("red-loop-0", 0),
          artForLoop("red-loop-1", 1),
          { id: "logic", name: "write_logic", input: { room: 0, source } },
        ],
        followup: [
          artForLoop("rejected", placeholderLoop ? 2 : 0, 7, failedReplacement),
          ...(twoFailures ? [artForLoop("rejected-loop-1", 1)] : []),
          ...(bothScopes ? [artForLoop("rejected-in-place", 0)] : []),
        ],
        retry: () => [
          sourceFallback
            ? {
                id: "retry",
                name: "write_view",
                input: {
                  num: 7,
                  source: `view\ncel standing 1 1 0\n${retry === "whole VIEW source fallback" ? "2" : "."}\nendcel\nloop 0 standing\nendview`,
                },
              }
            : artForLoop(
                "retry",
                placeholderLoop ? 3 : retry === "different loop" ? 1 : 0,
                retry === "different VIEW" ? 8 : 7,
                replaceRetry || placeholderLoop,
              ),
          ...(retry === "both failed loops" ? [artForLoop("retry-loop-1", 1)] : []),
        ],
        imageGenerator: {
          provider: "gemini",
          model: "stub",
          supportsTransparency: true,
          async generate() {
            if (++generations === 3 || ((twoFailures || bothScopes) && generations === 4))
              return { ok: false, error: failure };
            const rgba = new Uint8Array(12 * 12 * 4);
            const green = generations > 3 && retry !== "same artwork" && !sameStandingArt;
            for (let y = 2; y < 10; y++) {
              for (let x = 2; x < 10; x++)
                rgba.set(green ? [0, 170, 0, 255] : [170, 0, 0, 255], (y * 12 + x) * 4);
            }
            return {
              ok: true,
              image: {
                width: 12,
                height: 12,
                rgba,
                encodedBytes: new Uint8Array(),
                mime: "image/png",
              },
            };
          },
        },
      });
      assert.equal(results["rejected"]?.error, failure);
      if (twoFailures) assert.equal(results["rejected-loop-1"]?.error, failure);
      if (bothScopes) assert.equal(results["rejected-in-place"]?.error, failure);
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      if (retry === "both failed loops")
        assert.equal(results["retry-loop-1"]?.success, true, results["retry-loop-1"]?.error);

      const replaced = replaceRetry || retry === "whole VIEW source fallback";
      const repaired = retry === "same loop" || retry === "both failed loops" || replaced;
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      const review = agent.pending();
      assert.ok(review);
      const changes = review.changes();
      assert.deepEqual(changes.map(({ key }) => key).sort(), ["logic:0", "view:7"]);
      assert.equal(changes.find(({ key }) => key === "logic:0")?.content, source);
      const view = changes.find(({ key }) => key === "view:7")?.content;
      const compiled = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: review.proposal.documents(),
        profileId: "2.936",
      });
      const payload = openContainer(compiled.files()).getResource("view", 7);
      assert.ok(payload);
      const expectedColors = replaced
        ? [sameStandingArt ? 4 : 2]
        : [repaired ? 2 : 4, retry === "both failed loops" ? 2 : 4];
      assert.deepEqual(
        parseView(payload).loops.map(({ cels }) => cels[0]!.pixels),
        expectedColors.map((color) =>
          new Uint8Array(retry === "whole VIEW source fallback" ? 1 : 32).fill(color),
        ),
      );
      const reply = agent.current().messages.find((message) => message.id === review.messageId);
      assert.ok(reply);
      if (repaired) assert.match(reply.text, /The art is ready/);
      else {
        assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
        assert.match(reply.text, /follow-up.*unanswered/i);
        assert.doesNotMatch(reply.text, /The art is ready/);
      }
      assert.equal(session.model.capture().read("view:7"), undefined);
      await agent.approve();
      assert.deepEqual(session.model.capture().read("view:7")?.content, view);
      assert.equal(session.model.capture().read("logic:0")?.content, source);
      const applied = session.model.capture().lastAdmissibleBuild;
      assert.ok(applied);
      assert.deepEqual(openContainer(applied.files()).getResource("view", 7), payload);
    } finally {
      session.dispose();
    }
  });
}

for (const scenario of [
  { retry: "drop the description", row: "4444", nextRow: "4444", key: "0", replace: true },
  { retry: "remap transparent pixels", row: "4.44", nextRow: "4.44", key: "1", replace: false },
  { retry: "swap unused indices", row: "4444", nextRow: "4444", key: "1", replace: true },
  { retry: "change opacity", row: "4.44", nextRow: "4444", key: "0", replace: true },
  { retry: "remap a rejected cel", row: "4.44", nextRow: "4.44", key: "1", replace: false },
  {
    retry: "change a rejected cel's opacity",
    row: "4.44",
    nextRow: "4444",
    key: "0",
    replace: false,
  },
] as const) {
  test(`A generated VIEW follow-up requires a visible repair (${scenario.retry})`, async () => {
    const { parseView } = await import("../../src/view/view.ts");
    const { session } = fixture();
    const { retry, row, nextRow, key, replace } = scenario;
    const description = "A red lantern";
    const write = (id: string, row: string, key: string) => ({
      id,
      name: "write_view",
      input: {
        num: 7,
        source: `view\ndescription "${description}"\ncel lantern 4 8 ${key}\n${`${row}\n`.repeat(8)}endcel\nloop 0 lantern\nendview`,
      },
    });
    const art = {
      name: "generate_view_art",
      input: {
        num: 7,
        prompt: description,
        layout: "strip",
        cels: 1,
        height: 8,
        loop: 0,
        replace,
        mirrorOppositeLoop: false,
        transparent: true,
        quality: null,
      },
    };
    const dropDescription = retry === "drop the description";
    const celRetry = retry.includes("rejected cel");
    const failure = "Image generator busy";
    let generations = 0;
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [write("lantern", row, "0")],
        followup: [
          celRetry
            ? {
                id: "rejected",
                name: "edit_cels",
                input: {
                  num: 7,
                  expectedRevision: "stale",
                  patches: [{ loop: 0, cel: 0, rows: null, recolor: [{ from: 4, to: 2 }] }],
                },
              }
            : { id: "rejected", ...art },
        ],
        retry: () => [
          dropDescription ? { id: "retry", ...art } : write("retry", nextRow, key),
          { id: "read-retry", name: "read_view", input: { num: 7, cels: null, rows: true } },
        ],
        imageGenerator: {
          provider: "gemini",
          model: "stub",
          supportsTransparency: true,
          async generate() {
            if (++generations === 1) return { ok: false, error: failure };
            const rgba = new Uint8Array(12 * 12 * 4);
            for (let y = 2; y < 10; y++) {
              for (let x = 2; x < 10; x++) rgba.set([170, 0, 0, 255], (y * 12 + x) * 4);
            }
            return {
              ok: true,
              image: {
                width: 12,
                height: 12,
                rgba,
                encodedBytes: new Uint8Array(),
                mime: "image/png",
              },
            };
          },
        },
      });
      assert.equal(results["lantern"]?.success, true, results["lantern"]?.error);
      if (celRetry) assert.match(results["rejected"]?.error ?? "", /Stale view/);
      else assert.equal(results["rejected"]?.error, failure);
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      const candidate = results["read-retry"]?.details;
      assert.ok(candidate);
      assert.equal(candidate["description"], dropDescription ? undefined : description);
      assert.deepEqual(candidate["rows"], [
        { loop: 0, cel: 0, rows: Array<string>(8).fill(nextRow.replaceAll(".", key)) },
      ]);

      const repaired = retry.includes("opacity");
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      if (!repaired) assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
      const review = agent.pending();
      assert.ok(review);
      const reply = agent.current().messages.find((message) => message.id === review.messageId);
      assert.ok(reply);
      assert.match(reply.text, repaired ? /The art is ready/ : /follow-up.*unanswered/i);
      const compiled = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: review.proposal.documents(),
        profileId: "2.936",
      });
      const payload = openContainer(compiled.files()).getResource("view", 7);
      assert.ok(payload);
      const view = parseView(payload);
      assert.equal(view.description, description);
      const cel = view.loops[0]?.cels[0];
      assert.ok(cel);
      assert.equal(cel.transparentColor, 0);
      const reviewedRow = (repaired ? nextRow : row).replaceAll(".", "0");
      assert.deepEqual(cel.pixels, Uint8Array.from(reviewedRow.repeat(8), Number));
    } finally {
      session.dispose();
    }
  });
}

for (const scenario of [
  { retry: "refine a repaired sheet", replace: false },
  { retry: "refine a repaired sheet", replace: true },
  { retry: "only the back changes", replace: false },
  { retry: "only the back changes", replace: true },
  { retry: "omitted directions", replace: false },
  { retry: "all loops in separate writes", replace: false },
  { retry: "all loops in separate writes", replace: true },
  { retry: "undo the repair", replace: false },
  { retry: "undo after another rejection", replace: false },
  { retry: "incomplete replacement", replace: false },
  { retry: "refinement fails", replace: false },
] as const) {
  test(`A four-direction generation repairs one sheet (${scenario.retry}, replace ${scenario.replace})`, async () => {
    const { parseView } = await import("../../src/view/view.ts");
    const { session } = fixture();
    const { retry, replace } = scenario;
    const art = {
      name: "generate_view_art",
      input: {
        num: 7,
        prompt: "A walking courier",
        layout: "four_direction",
        cels: 1,
        height: 12,
        loop: null,
        replace,
        mirrorOppositeLoop: false,
        transparent: true,
        quality: null,
      },
    };
    const strip = (id: string, replace: boolean, loop = 3) => ({
      id,
      ...art,
      input: { ...art.input, layout: "strip", loop, replace },
    });
    const repeatFailure = retry === "undo after another rejection";
    const splitLoops = retry === "all loops in separate writes";
    const backOnly =
      retry === "only the back changes" || retry === "undo the repair" || repeatFailure;
    const needsRefinement = [
      "refine a repaired sheet",
      "undo the repair",
      "undo after another rejection",
      "incomplete replacement",
      "refinement fails",
    ].includes(retry);
    let generations = 0;
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [{ id: "initial-sheet", ...art }],
        followup: [{ id: "rejected", ...art }],
        retry: () =>
          splitLoops
            ? [0, 1, 2, 3].map((loop) => strip(loop ? `retry-${loop}` : "retry", false, loop))
            : [
                retry === "omitted directions" ? strip("retry", replace) : { id: "retry", ...art },
                ...(repeatFailure ? [{ id: "rejected-again", ...art }] : []),
              ],
        refine: needsRefinement
          ? (results) => [
              repeatFailure
                ? { id: "refine", ...art }
                : retry === "incomplete replacement"
                  ? strip("refine", true)
                  : {
                      id: "refine",
                      name: "edit_cels",
                      input: {
                        num: 7,
                        expectedRevision:
                          retry === "refinement fails"
                            ? "stale"
                            : results["retry"]?.details?.["revision"],
                        patches: [
                          {
                            loop: retry === "undo the repair" ? 3 : 2,
                            cel: 0,
                            rows: null,
                            recolor: [{ from: 2, to: retry === "undo the repair" ? 4 : 1 }],
                          },
                        ],
                      },
                    },
            ]
          : undefined,
        imageGenerator: {
          provider: "gemini",
          model: "stub",
          supportsTransparency: true,
          async generate({ size }) {
            if (++generations === 2 || (repeatFailure && generations === 4))
              return { ok: false, error: "Image generator busy" };
            const rows = size === "1536x1024" ? 3 : 1;
            const width = 32;
            const height = 32 * rows;
            const rgba = new Uint8Array(width * height * 4);
            for (let row = 0; row < rows; row++) {
              const green =
                (generations === 3 || (generations > 3 && !repeatFailure)) &&
                (!backOnly || row === 2);
              for (let y = row * 32 + 8; y < row * 32 + 24; y++)
                for (let x = 8; x < 24; x++)
                  rgba.set(green ? [0, 170, 0, 255] : [170, 0, 0, 255], (y * width + x) * 4);
            }
            return {
              ok: true,
              image: { width, height, rgba, encodedBytes: new Uint8Array(), mime: "image/png" },
            };
          },
        },
      });
      assert.equal(results["initial-sheet"]?.success, true, results["initial-sheet"]?.error);
      assert.equal(results["rejected"]?.error, "Image generator busy");
      if (repeatFailure) assert.equal(results["rejected-again"]?.error, "Image generator busy");
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      if (splitLoops)
        for (const loop of [1, 2, 3])
          assert.equal(results[`retry-${loop}`]?.success, true, results[`retry-${loop}`]?.error);
      if (needsRefinement)
        assert.equal(
          results["refine"]?.success,
          retry !== "refinement fails",
          results["refine"]?.error,
        );
      const repaired =
        retry === "refine a repaired sheet" ||
        retry === "only the back changes" ||
        (splitLoops && !replace);
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      const review = agent.pending();
      assert.ok(review);
      const compiled = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: review.proposal.documents(),
        profileId: "2.936",
      });
      const payload = openContainer(compiled.files()).getResource("view", 7);
      assert.ok(payload);
      assert.deepEqual(
        parseView(payload).loops.map(({ cels }) => cels[0]!.pixels[0]),
        repaired
          ? backOnly
            ? [4, 4, 4, 2]
            : splitLoops
              ? [2, 2, 2, 2]
              : [2, 2, 1, 2]
          : [4, 4, 4, 4],
      );
    } finally {
      session.dispose();
    }
  });
}

for (const {
  retry,
  includePriority = false,
  binary = false,
  color,
  refinement,
  generic = false,
  repeatFailure = false,
} of [
  { retry: "comment only" },
  { retry: "Priority only (Visual requested)" },
  { retry: "Priority only (Visual and Priority requested)", includePriority: true },
  { retry: "equivalent binary baseline", binary: true },
  { retry: "equivalent shape composition" },
  { retry: "equivalent coordinated proposal" },
  { retry: "equivalent generated art" },
  { retry: "visible source edit", color: 2 },
  { retry: "generic source comment", generic: true, color: 1 },
  { retry: "another room" },
  { retry: "invalid source" },
  { retry: "restores the original Visual", refinement: "restore Visual" },
  {
    retry: "restores the original Visual after another failure",
    refinement: "restore Visual",
    repeatFailure: true,
  },
  { retry: "retains the Visual repair", color: 2, refinement: "add Priority" },
  { retry: "drops requested Priority", includePriority: true, refinement: "drop Priority" },
]) {
  const rule = generic
    ? "A generic PICTURE retry can change source only"
    : "Repairing a generated PICTURE requires a visible change";
  test(`${rule} (${retry})`, async () => {
    const { compilePictureSource } = await import("../../src/picture/source.ts");
    const { renderPicture } = await import("../../src/picture/renderer.ts");
    const { createPictureSurface } = await import("../../src/types.ts");
    const { session } = fixture();
    const original = "vis 1\nfill 0,0\nend\n";
    const green = original.replace("vis 1", "vis 2");
    const depth = "vis off\npri 7\nline 80,110 90,110\n";
    const withDepth = (scene: string) => scene.replace("end\n", depth + "end\n");
    const write = (id: string, source: string, room = 1) => ({
      id,
      name: "write_picture",
      input: { room, source },
    });
    const read = {
      id: "read",
      name: "read_picture",
      input: { num: 1, offset: null, limit: null, include: "source" },
    };
    const edit = (id: string, revision: unknown, find: string, replace: string) => ({
      id,
      name: "edit_source",
      input: { kind: "picture", num: 1, expectedRevision: revision, edits: [{ find, replace }] },
    });
    const art = {
      name: "generate_picture_art",
      input: { room: 1, prompt: "A forest", includePriority, quality: null, priorityBase: null },
    };
    const failure = "Image generator busy";
    const baseline = binary ? compilePictureSource(original).bytes : original;
    let generations = 0;
    try {
      if (binary) {
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Native picture", [
            { key: "picture:1", content: baseline },
          ]),
          label: "Native picture",
          origin: "picture",
          author: "creator",
        });
        assert.deepEqual(session.model.capture().read("picture:1")?.content, baseline);
      }
      const { agent, results } = await runArtFollowup({
        session,
        initial: [
          {
            id: "logic",
            name: "write_logic",
            input: { room: 0, source: 'print("Find the forest."); return;' },
          },
        ],
        followup: [
          generic ? edit("rejected", "stale", "vis 1", "vis 2") : { id: "rejected", ...art },
          ...(generic || retry === "visible source edit" ? [read] : []),
        ],
        retry: (results) => {
          switch (retry) {
            case "Priority only (Visual requested)":
            case "Priority only (Visual and Priority requested)":
              return [write("retry", withDepth(original))];
            case "equivalent binary baseline":
              return [write("retry", original)];
            case "equivalent shape composition":
              return [
                {
                  id: "retry",
                  name: "draw_picture_items",
                  input: { room: 1, backgroundColor: 1, shapes: [] },
                },
              ];
            case "equivalent coordinated proposal":
              return [
                {
                  id: "retry",
                  name: "propose_changes",
                  input: {
                    label: "Forest",
                    changes: [{ key: "picture:1", content: "# retry\n" + original }],
                  },
                },
              ];
            case "equivalent generated art":
              return [{ id: "retry", ...art }];
            case "visible source edit":
            case "generic source comment":
              return [
                edit(
                  "retry",
                  results["read"]?.details?.["revision"],
                  "vis 1",
                  generic ? "# retry\nvis 1" : "vis 2",
                ),
              ];
            case "another room":
              return [write("retry", green, 2)];
            case "invalid source":
              return [write("retry", "vis invalid\nend\n")];
            default:
              return [
                write(
                  "retry",
                  includePriority ? withDepth(green) : refinement ? green : "# retry\n" + original,
                ),
                ...(repeatFailure ? [{ id: "rejected-again", ...art }] : []),
              ];
          }
        },
        refine: refinement
          ? (results) => {
              if (refinement === "restore Visual") return [write("refine", withDepth(original))];
              return refinement === "drop Priority"
                ? [
                    edit(
                      "refine",
                      results["retry"]?.details?.["revision"],
                      depth,
                      "# removed Priority\n",
                    ),
                  ]
                : [
                    edit(
                      "refine",
                      results["retry"]?.details?.["revision"],
                      "end\n",
                      depth + "end\n",
                    ),
                  ];
            }
          : undefined,
        imageGenerator: {
          provider: "gemini",
          model: "stub",
          supportsTransparency: true,
          async generate() {
            if (++generations === 1 || repeatFailure) return { ok: false, error: failure };
            const rgba = new Uint8Array(8 * 8 * 4);
            for (let i = 0; i < rgba.length; i += 4) rgba.set([0, 0, 170, 255], i);
            return {
              ok: true,
              image: {
                width: 8,
                height: 8,
                rgba,
                encodedBytes: new Uint8Array(),
                mime: "image/png",
              },
            };
          },
        },
      });
      if (generic) assert.match(results["rejected"]?.error ?? "", /changed/i);
      else assert.equal(results["rejected"]?.error, failure);
      if (repeatFailure) assert.equal(results["rejected-again"]?.error, failure);
      assert.equal(results["retry"]?.success, retry !== "invalid source", results["retry"]?.error);
      if (refinement) assert.equal(results["refine"]?.success, true, results["refine"]?.error);
      const repaired = color !== undefined;
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      if (!repaired && retry !== "invalid source")
        assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
      const review = agent.pending();
      assert.ok(review);
      assert.deepEqual(
        review
          .changes()
          .map(({ key }) => key)
          .sort(),
        repaired ? ["logic:0", "picture:1"] : ["logic:0"],
      );
      if (!repaired) assert.deepEqual(review.proposal.documents()["picture:1"], baseline);
      const reply = agent.current().messages.find((message) => message.id === review.messageId);
      assert.match(reply?.text ?? "", repaired ? /The art is ready/ : /follow-up.*unanswered/i);
      const compiled = compileProjectDocuments({
        files: Object.fromEntries(createContainer().files),
        documents: review.proposal.documents(),
        profileId: "2.936",
      });
      const payload = openContainer(compiled.files()).getResource("picture", 1);
      assert.ok(payload);
      const surface = createPictureSurface();
      renderPicture(payload, surface);
      assert.ok(surface.visual.every((pixel) => pixel === (color ?? 1)));
      assert.equal(surface.priority[110 * 160 + 80], refinement === "add Priority" ? 7 : 4);
    } finally {
      session.dispose();
    }
  });
}

for (const retry of [
  "full generation",
  "refined generation with default Priority",
  "fallback",
  "omitted Priority",
  "complete source",
  "visual-only source",
  "refined source",
  "split repair",
  "split repair with default Priority",
] as const) {
  test(`A PICTURE retry must satisfy the requested Priority (${retry})`, async () => {
    const { session } = fixture();
    const art = {
      name: "generate_picture_art",
      input: {
        room: 1,
        prompt: "A forest",
        includePriority: true,
        quality: null,
        priorityBase: null,
      },
    };
    const splitRepair = retry.startsWith("split repair");
    const sourceWrite =
      splitRepair || ["complete source", "visual-only source", "refined source"].includes(retry);
    const refineDefault = retry === "refined generation with default Priority";
    const picturedTree = '# @item tree "Tree" art\nvis 2\nrect 20,20 30,30\nfill 25,25\n# @end\n';
    let generations = 0;
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [
          {
            id: "logic",
            name: "write_logic",
            input: { room: 0, source: 'print("Find the forest."); return;' },
          },
        ],
        followup: [{ id: "rejected", ...art }],
        retry: () => [
          sourceWrite
            ? {
                id: "retry",
                name: "write_picture",
                input: {
                  room: 1,
                  source:
                    picturedTree +
                    (splitRepair || retry === "visual-only source"
                      ? ""
                      : "vis off\npri 7\nline 80,110 90,110\n") +
                    "end\n",
                },
              }
            : {
                id: "retry",
                ...art,
                input: { ...art.input, includePriority: retry !== "omitted Priority" },
              },
        ],
        refine:
          retry === "refined source" || splitRepair
            ? (results) => [
                {
                  id: "refine",
                  name: "add_priority",
                  input: {
                    num: 1,
                    itemId: "tree",
                    expectedRevision: results["retry"]?.details?.["revision"],
                    baseY: retry === "split repair" ? 115 : null,
                    priorityBase: null,
                  },
                },
              ]
            : refineDefault
              ? (results) => [
                  {
                    id: "refine",
                    name: "edit_source",
                    input: {
                      kind: "picture",
                      num: 1,
                      expectedRevision: results["retry"]?.details?.["revision"],
                      edits: [{ find: "end", replace: "vis 2\nline 0,0 1,0\nend" }],
                    },
                  },
                ]
              : undefined,
        imageGenerator: {
          provider: "gemini",
          model: "stub",
          supportsTransparency: true,
          async generate({ kind }) {
            if (++generations === 1 || (kind === "variation" && retry === "fallback"))
              return { ok: false, error: "Image generator busy" };
            return {
              ok: true,
              image: {
                width: 8,
                height: 8,
                rgba: new Uint8Array(8 * 8 * 4).fill(255),
                encodedBytes: new Uint8Array(),
                mime: "image/png",
              },
            };
          },
        },
      });
      assert.equal(results["rejected"]?.error, "Image generator busy");
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      assert.equal(generations, sourceWrite ? 1 : retry === "omitted Priority" ? 2 : 3);
      assert.equal(
        results["retry"]?.message?.includes("Priority pass failed"),
        retry === "fallback",
      );
      if (refineDefault)
        assert.match(results["retry"]?.message ?? "", /Priority pass found no standing foreground/);
      if (retry === "refined source" || refineDefault || splitRepair)
        assert.equal(results["refine"]?.success, true, results["refine"]?.error);
      const repaired =
        retry === "full generation" ||
        retry === "complete source" ||
        retry === "refined source" ||
        retry === "split repair" ||
        refineDefault;
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      if (!repaired) assert.match(results["revised-finish"]?.error ?? "", /Repair or withdraw/);
      if (retry === "refined source")
        assert.match(
          String(agent.pending()?.proposal.documents()["picture:1"]),
          /# @depth base=30/,
        );
      assert.deepEqual(
        agent
          .pending()
          ?.changes()
          .map(({ key }) => key)
          .sort(),
        repaired ? ["logic:0", "picture:1"] : ["logic:0"],
      );
    } finally {
      session.dispose();
    }
  });
}

for (const retry of ["same cel", "different cel", "one unchanged cel"] as const) {
  test(`A cel retry must change each rejected cel (${retry})`, async () => {
    const { ROBOT_CELS } = await import("../../test/studioAgentFixtures.ts");
    const { session } = fixture();
    const patch = (
      id: string,
      expectedRevision: string,
      cels: { cel: number; from?: number; to: number }[],
    ) => ({
      id,
      name: "edit_cels",
      input: {
        num: 7,
        expectedRevision,
        patches: cels.map(({ cel, from = 12, to }) => ({
          loop: 0,
          cel,
          rows: null,
          recolor: [{ from, to }],
        })),
      },
    });
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [
          {
            id: "robot",
            name: "propose_changes",
            input: {
              label: "Robot",
              changes: [
                { key: "view:7", content: JSON.stringify({ loops: [{ cels: ROBOT_CELS }] }) },
              ],
            },
          },
        ],
        followup: [
          patch("rejected", "stale", [
            { cel: 0, to: 2 },
            ...(retry === "one unchanged cel" ? [{ cel: 1, to: 2 }] : []),
          ]),
          { id: "read", name: "read_view", input: { num: 7, cels: null, rows: false } },
        ],
        retry: (results) => [
          patch("retry", String(results["read"]?.details?.["revision"]), [
            { cel: retry === "different cel" ? 1 : 0, to: 2 },
            ...(retry === "one unchanged cel" ? [{ cel: 1, from: 3, to: 2 }] : []),
          ]),
        ],
      });
      assert.match(results["rejected"]?.error ?? "", /Stale view/);
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      const repaired = retry === "same cel";
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      assert.ok(agent.pending());
    } finally {
      session.dispose();
    }
  });
}

for (const itemId of ["tree", "rock"]) {
  test(`A Priority retry must change the rejected picture item (retry ${itemId})`, async () => {
    const { session } = fixture();
    const source = [
      '# @item tree "Tree" art',
      "vis 2",
      "rect 20,20 30,30",
      "fill 25,25",
      "# @end",
      '# @item rock "Rock" art',
      "vis 7",
      "rect 50,50 60,60",
      "fill 55,55",
      "# @end",
      "end",
      "",
    ].join("\n");
    const priority = (id: string, itemId: string, expectedRevision: string) => ({
      id,
      name: "add_priority",
      input: { num: 1, itemId, expectedRevision, baseY: null, priorityBase: null },
    });
    try {
      const { agent, results } = await runArtFollowup({
        session,
        initial: [{ id: "scene", name: "write_picture", input: { room: 1, source } }],
        followup: [
          priority("rejected", "tree", "stale"),
          {
            id: "read",
            name: "read_picture",
            input: { num: 1, offset: null, limit: null, include: "source" },
          },
        ],
        retry: (results) => [
          priority("retry", itemId, String(results["read"]?.details?.["revision"])),
        ],
      });
      assert.match(results["rejected"]?.error ?? "", /picture changed/i);
      assert.equal(results["retry"]?.success, true, results["retry"]?.error);
      const repaired = itemId === "tree";
      assert.equal(results["revised-finish"]?.success, repaired, results["revised-finish"]?.error);
      const picture = agent.pending()?.proposal.documents()["picture:1"];
      if (repaired) assert.match(String(picture), /# @depth base=30/);
      else assert.equal(picture, source);
    } finally {
      session.dispose();
    }
  });
}

test("A second follow-up preserves the first answer through automatic approval", () =>
  queuedFollowup("none"));
for (const laterChange of ["an additional picture", "a different sign"] as const)
  test(`A second follow-up keeps answers for the edits it hands over (${laterChange})`, () =>
    queuedFollowup(laterChange));

async function queuedFollowup(laterChange: "none" | "an additional picture" | "a different sign") {
  const { session } = fixture();
  const answeringFirst = Promise.withResolvers<void>();
  const secondQueued = Promise.withResolvers<void>();
  const firstAnswer = "The sign stands at the path entrance.";
  const secondAnswer =
    laterChange === "a different sign"
      ? "The sign stands by the gate. LOOK SIGN reads it."
      : "LOOK SIGN reads it.";
  const firstQuestion = "Where will the sign be?";
  const laterWrites =
    laterChange === "a different sign"
      ? [
          {
            id: "move",
            name: "write_logic",
            input: { room: 0, source: 'print("At the gate"); return;' },
          },
        ]
      : laterChange === "an additional picture"
        ? [
            {
              id: "picture",
              name: "write_picture",
              input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
            },
          ]
        : [];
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
      toolCalls: [...laterWrites, { id: "finish", name: "finish", input: { testReasons: [] } }],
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
    agent.steer(firstQuestion);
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
    if (laterChange === "a different sign") assert.ok(requests[3]?.includes(firstQuestion));
    else assert.doesNotMatch(requests[3]!, /Where will the sign be|What do I type to read it/);
    assert.equal(agent.pending(), null);
    const result = messages.find((message) => message.result?.kind === "changes")!;
    assert.equal(agent.reviewOutcome(result.id), "Applied automatically");
    assert.equal(
      result.text,
      laterChange === "a different sign" ? secondAnswer : `${firstAnswer}\n\n${secondAnswer}`,
    );
  } finally {
    secondQueued.resolve();
    session.dispose();
  }
}

for (const read of ["read_document", "read_logic"] as const) {
  for (const changeSign of [true, false]) {
    test(`A queued follow-up keeps an answer current after ${read} (${changeSign ? "sign edit" : "vocabulary edit"})`, async () => {
      const { session } = fixture();
      const green = 'print("Green"); return;';
      const yellow = 'print("Yellow"); return;';
      const question = "What does the sign say?";
      const readComplete = Promise.withResolvers<void>();
      const continueAnswer = Promise.withResolvers<void>();
      const initial = Promise.withResolvers<void>();
      const finish = { id: "finish", name: "finish", input: { testReasons: [] } };
      const requests: string[] = [];
      const results: Record<string, AgentToolResult> = {};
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
          async sendUserMessage(text, _images, options) {
            requests.push(text);
            if (requests.length === 1) {
              await initial.promise;
              return {
                toolCalls: [
                  {
                    id: "paint",
                    name: "write_picture",
                    input: { room: 1, source: "vis 2\nfill 0,0\nend\n" },
                  },
                ],
              };
            }
            if (requests.length === 2) {
              return {
                toolCalls: [
                  {
                    id: "read",
                    name: read,
                    input:
                      read === "read_document"
                        ? { key: "logic:0", offset: null, limit: null }
                        : { num: 0, offset: null, limit: null },
                  },
                ],
              };
            }
            if (options?.textOnly) return { text: "The sign says Yellow.", toolCalls: [] };
            const write = changeSign
              ? { id: "write", name: "write_logic", input: { room: 0, source: yellow } }
              : {
                  id: "write",
                  name: "propose_changes",
                  input: {
                    label: "Vocabulary",
                    changes: [{ key: "words", content: '[["look",1],["sign",2]]' }],
                  },
                };
            return {
              text: `Follow-up answer: ${changeSign ? "The sign was updated." : "SIGN was added."}`,
              toolCalls: [write, finish],
            };
          },
          async complete() {
            readComplete.resolve();
            await continueAnswer.promise;
            return { text: "Follow-up answer: The sign says Green.", toolCalls: [] };
          },
        }),
      });
      agent.autoApprove = true;
      try {
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Green sign", [
            { key: "logic:0", content: green },
          ]),
          label: "Green sign",
          origin: "logic",
          author: "creator",
        });
        const running = agent.send("Repaint the room");
        agent.steer(question);
        initial.resolve();
        await Promise.race([readComplete.promise, running]);
        assert.equal(results["read"]?.success, true);
        assert.match(results["read"]?.message ?? "", /Green/);
        agent.steer(changeSign ? "Change the sign to Yellow" : "Add SIGN to the vocabulary");
        continueAnswer.resolve();
        await running;
        const reply = agent
          .current()
          .messages.find((message) => message.result?.kind === "changes");
        assert.ok(reply);
        assert.equal(agent.reviewOutcome(reply.id), "Applied automatically");
        assert.equal(session.model.capture().read("logic:0")?.content, changeSign ? yellow : green);
        assert.match(reply.text, changeSign ? /The sign says Yellow/ : /The sign says Green/);
        if (changeSign) {
          assert.doesNotMatch(reply.text, /The sign says Green/);
          assert.ok(requests.at(-1)?.includes(question));
        } else {
          assert.equal(requests.length, 3);
          assert.equal(session.model.capture().read("words")?.content, '[["look",1],["sign",2]]');
        }
      } finally {
        initial.resolve();
        continueAnswer.resolve();
        session.dispose();
      }
    });
  }
}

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
test("reject, auto-approve and stale proposals preserve the manual base", async () => {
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
  assert.equal(agent.pending()!.stale(), true);
  await assert.rejects(agent.approve(), /changed/i);
  assert.equal(session.model.capture().read("logic:0")!.content, 'print("Manual"); return;');
  assert.ok(agent.pending());
  session.dispose();
});
for (const mode of ["review", "auto"] as const) {
  for (const refused of [false, true]) {
    test(
      mode +
        " approval saves creator drafts " +
        (refused ? "and holds review on a refused write" : "and updates approved agent changes"),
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
          assert.equal(Boolean(agent.pending()), refused);
          assert.equal(
            session.history.capture().commits.some((commit) => commit.author === "agent"),
            !refused,
          );
          assert.equal(session.drafts().changes()[0]?.content, 'print("Creator typing"); return;');
          assert.notEqual(
            session.model.capture().read("logic:0")!.content,
            'print("Creator typing"); return;',
          );
        } finally {
          draftRecords.set = set;
          session.dispose();
        }
      },
    );
  }
}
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
test("notes are read by every chat, agent updates are versioned, and Restore returns to before a message", async () => {
  const { session, agent, sent } = fixture();
  await agent.send("notes lesson");
  await agent.approve();
  const message = agent.current().messages.at(-1)!.id;
  agent.newChat();
  await agent.send("Read notes");
  assert.ok(sent.at(-1)!.includes("Keep the tone friendly."));
  await agent.restoreBefore(message);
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
    worldTick: 0,
    planDurableRev: "",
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
    awaitPatched: async () => assert.fail("Settings install no resources"),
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
  const { refreshProjectAgent } = await import("../src/agent/projectTurn.ts");
  refreshProjectAgent(session, author.state, "2.936");
  holding = true;
  author.state.authoring.world.rooms["2"] = {
    title: "The Gallery",
    description: "A long hall with a locked door.",
    exits: {},
  };
  const nameSaved = controller.persistSessionState();
  await Promise.race([
    admission,
    nameSaved.then(() => assert.fail("Plan edit waits for admission")),
  ]);
  author.state.authoring.world.rooms["2"]!.description = "A long gallery of portraits.";
  const briefSaved = controller.persistSessionState();
  refreshProjectAgent(session, author.state, "2.936");
  release();
  const saved = await Promise.all([nameSaved, briefSaved]);
  const world = JSON.parse(String(session.model.capture().read("world")!.content));
  assert.equal(world.rooms["2"]?.title, "The Gallery");
  assert.equal(world.rooms["2"]?.description, "A long gallery of portraits.");
  assert.equal(saved[1], true, "the latest plan edit is durable");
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
  test(`${provider} dropped response records a truthful interruption after staged notes`, async (t) => {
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
    await assert.rejects(agent.send("Write notes"), /stream|message|chunks/i);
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
    assert.equal(reopened.pending()!.stale(), false);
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
    await reopened.restoreBefore(message.id);
    await reopened.send("What changed?");
    assert.match(JSON.stringify(bodies.at(-1)), /monotio.agi.user-action/);
    assert.match(JSON.stringify(bodies.at(-1)), /undo/);
    assert.match(JSON.stringify(bodies.at(-1)), /restore/);
    session.dispose();
  });
  test(`${provider} restored pending review detects a moved base and rejection is saved`, async (t) => {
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
    assert.equal(reopened.pending()!.stale(), true);
    await assert.rejects(reopened.approve(), /project changed/i);
    await reopened.reject();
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
    await assert.rejects(agent.send("Write notes"), /stream|message|chunks/i);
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
  assert.equal(reopened.pending()!.stale(), true);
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
    await assert.rejects(agent.send("Write notes"), /stream|message|chunks/i);
    await human;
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
  agent.autoApprove = true;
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
    assert.equal(agent.error, `${name} did not accept your API key. Check it in AI settings.`);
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
          reviewer.pending()!.stale(),
          false,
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
              throw new Error("Project changes are stale.");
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
        await assert.rejects(agent.undoMessage(message.id), /Later edits changed tests/);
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
          gameTestReviewLines(
            review.proposal.base.read("tests")?.content,
            review.proposal.documents()["tests"],
            PROFILES["2.936"]!,
          ),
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
    assert.deepEqual(gameTestReviewLines(shown.before, shown.after, PROFILES["2.936"]!), [
      'Changed test "Future"',
    ]);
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
        gameTestReviewLines(shown.before, shown.after, PROFILES["2.936"]!),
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
    await assert.rejects(agent.send("Trigger failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.newChat();
    assert.equal(agent.error, "", "newChat clears the error from the prior chat");

    await assert.rejects(agent.send("Trigger second failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.resume(firstId);
    assert.equal(agent.error, "", "resume clears the error from the prior chat");

    await assert.rejects(agent.send("Trigger third failure"), /Simulated provider failure/);
    assert.equal(agent.error, "Simulated provider failure.");

    agent.deleteChat(firstId);
    assert.notEqual(agent.current().id, firstId);
    assert.equal(agent.error, "", "deleteChat clears the error when removing the active chat");
  } finally {
    session.dispose();
  }
});
