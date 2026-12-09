/**
 * Targeted regression suite for the Release 1.3.0 outside-expert review
 * correction pass (F02, F04, F06, F07, L01, L05, L07).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentImageGenerator } from "../src/agent/agentImageGenerator.ts";
import { AgentCancelledError, AgentRun, type AgentRunState } from "../src/agent/agentRun.ts";
import { createGeminiConversation } from "../src/agent/llmClient.ts";
import {
  createSessionModeState,
  stepSessionMode,
  type DisposableProjectSession,
} from "../src/engine/sessionModeMachine.ts";
import {
  discardProjectSaveRecoveries,
  markProjectSaveRecovery,
  projectSaveJournalKey,
  readProjectSaveRecoveries,
  writeProjectSaveJournal,
} from "../src/project/projectSaveJournal.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { testProjectId } from "./identity.ts";
import { collectStaticClosure } from "../../scripts/check-bundle-budget.ts";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { loadAiSettings } from "../src/settings/aiSettings.ts";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makeGeminiSettings(apiKey: string) {
  const settings = loadAiSettings(memoryStorage(), DEFAULT_MODELS, false);
  settings.provider = "gemini";
  settings.profiles.gemini.apiKey = apiKey;
  settings.image = { provider: "gemini", model: "gemini-nano-banana-3" };
  return settings;
}

test("F02: submitted image failure without usage marks usageIncomplete while missing-key refusal does not", async () => {
  let latest: AgentRunState | undefined;
  const run = new AgentRun(
    "gemini-4-neon",
    (next) => {
      latest = next;
    },
    5,
  );
  const noKeyGen = createAgentImageGenerator({
    settings: () => makeGeminiSettings(""),
    run: () => run,
  });
  const missingKeyOutcome = await noKeyGen.generate({
    toolName: "generate_picture_art",
    kind: "generate",
    role: "room",
    prompt: "Castle",
    size: "1024x1024",
    quality: "medium",
    transparent: false,
  });
  assert.equal(missingKeyOutcome.ok, false);
  assert.equal(latest?.usageIncomplete ?? false, false);

  const failingGen = createAgentImageGenerator({
    settings: () => makeGeminiSettings("test-gemini-key"),
    run: () => run,
    fetch: (async () => {
      throw new Error("Simulated transport disconnect after submit");
    }) as typeof fetch,
  });
  const failedOutcome = await run.run(() =>
    failingGen.generate({
      toolName: "generate_picture_art",
      kind: "generate",
      role: "room",
      prompt: "Castle",
      size: "1024x1024",
      quality: "medium",
      transparent: false,
    }),
  );
  assert.equal(failedOutcome.ok, false);
  assert.equal(latest?.usageIncomplete, true);
});

test("L07: cancelling an active AgentRun during image decode throws AgentCancelledError and retains recorded spend", async () => {
  let latest: AgentRunState | undefined;
  const run = new AgentRun(
    "gemini-4-neon",
    (next) => {
      latest = next;
    },
    5,
  );
  let releaseDecode!: () => void;
  const decodeStarted = new Promise<void>((resolve) => {
    releaseDecode = resolve;
  });
  let finishDecode!: () => void;
  const waitDecode = new Promise<void>((resolve) => {
    finishDecode = resolve;
  });

  const pngBase64 = Buffer.from(encodePngRgba(8, 8, new Uint8Array(8 * 8 * 4).fill(255))).toString(
    "base64",
  );
  const gen = createAgentImageGenerator({
    settings: () => makeGeminiSettings("test-gemini-key"),
    run: () => run,
    fetch: (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: pngBase64 } }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 1290,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch,
    decodeImage: async () => {
      releaseDecode();
      await waitDecode;
      return { width: 1, height: 1, rgba: new Uint8Array([0, 0, 0, 255]) };
    },
  });

  await run.run(async () => {
    const promise = gen.generate({
      toolName: "generate_picture_art",
      kind: "generate",
      role: "room",
      prompt: "Castle",
      size: "1024x1024",
      quality: "medium",
      transparent: false,
    });
    await decodeStarted;
    run.cancel();
    finishDecode();
    await assert.rejects(() => promise, AgentCancelledError);
  });
  assert.ok((latest?.reportedSpent ?? 0) > 0, "already-received image receipt must be retained");
});

test("F06: Gemini SSE mid-stream parser error cancels the unfinished reader before releasing lock", async () => {
  let cancelCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {invalid-json\n\n"));
      },
      cancel() {
        cancelCalls++;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    const session = createGeminiConversation(
      {
        provider: "gemini",
        apiKey: "test-key",
        model: "gemini-4-neon",
        systemPrompt: "Test",
      },
      undefined,
      undefined,
      [],
    );
    await assert.rejects(
      () => session.sendUserMessage("hello"),
      /The provider stream ended before completing/,
    );
    assert.equal(cancelCalls, 1, "unfinished SSE stream must be cancelled once on parse failure");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("F07: collectStaticClosure rejects missing referenced chunks and deduplicates shared chunks", () => {
  const byFile = new Map([
    [
      "assets/entry.js",
      {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["assets/shared.js", "assets/a.js"],
        dynamicImports: [],
        css: [],
        modules: [],
      },
    ],
    [
      "assets/a.js",
      {
        file: "assets/a.js",
        isEntry: false,
        imports: ["assets/shared.js"],
        dynamicImports: [],
        css: [],
        modules: [],
      },
    ],
    [
      "assets/shared.js",
      {
        file: "assets/shared.js",
        isEntry: false,
        imports: [],
        dynamicImports: [],
        css: [],
        modules: [],
      },
    ],
  ]);
  const closed = collectStaticClosure(["assets/entry.js"], byFile);
  assert.equal(closed.length, 3);

  const broken = new Map(byFile);
  broken.delete("assets/shared.js");
  assert.throws(
    () => collectStaticClosure(["assets/entry.js"], broken),
    /missing referenced chunk assets\/shared\.js/,
  );
});

test("L01: resolveSessionOpen still disposes an obsolete session even if epoch invalidation flipped closed", () => {
  const staleHandle: DisposableProjectSession = {
    closed: true,
    runToken: "run-1",
    dispose() {},
  };
  let state = createSessionModeState<DisposableProjectSession, unknown, unknown>();
  const started1 = stepSessionMode(state, {
    type: "beginSessionOpen",
    runToken: "run-1",
    task: Promise.resolve(),
  });
  state = started1.state;
  const epoch1 = state.session.epoch;
  // Advance epoch so epoch1's resolution is obsolete, while staleHandle already reports closed.
  state = stepSessionMode(state, {
    type: "beginSessionOpen",
    runToken: "run-2",
    task: Promise.resolve(),
  }).state;
  const obsolete = stepSessionMode(state, {
    type: "resolveSessionOpen",
    epoch: epoch1,
    session: staleHandle,
  });
  assert.deepEqual(obsolete.effects, [{ type: "disposeSession", session: staleHandle }]);
});

test("L05: readProjectSaveRecoveries and discardProjectSaveRecoveries find source-keyed journals targeting a forked remix", () => {
  const storage = memoryStorage();
  const catalogSource = testProjectId("catalog-adventure-department");
  const forkedRemix = testProjectId("remix-123");
  const journalKey = projectSaveJournalKey(catalogSource, "tab1");
  writeProjectSaveJournal(storage, journalKey, [
    {
      attempted: true,
      request: {
        projectId: forkedRemix,
        commitId: "edit-1",
        workspaceId: "editor",
        buildId: "a".repeat(64),
        expected: null,
        documents: [{ key: "logic:1", version: 1 }],
        data: {
          title: "Adventure Department",
          files: { "VOL.0": Uint8Array.of(1, 2, 3) },
          words: [],
        },
      },
    },
  ]);
  const raw = storage.getItem(journalKey)!;
  markProjectSaveRecovery(storage, journalKey, "Another tab edited this project.");

  const recoveries = readProjectSaveRecoveries(storage, forkedRemix);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]!.key, journalKey);

  discardProjectSaveRecoveries(storage, forkedRemix, [{ key: journalKey, raw }]);
  assert.equal(readProjectSaveRecoveries(storage, forkedRemix).length, 0);
  assert.equal(storage.getItem(journalKey), null);
});

test("F04: rebase arriving while snapshotForTransfer awaits is drained and applied to transferred drafts", async () => {
  installIndexedDbFixture();
  installWebLocksFixture();
  const storage = memoryStorage();
  let resolveTransfer!: (value: {
    blocked: false;
    entries: {
      key: string;
      draftReceipt: string;
      storedReceipt: null;
      content: string;
      baseImage: string;
    }[];
    past: [];
    future: [];
  }) => void;
  const transferPromise = new Promise<{
    blocked: false;
    entries: {
      key: string;
      draftReceipt: string;
      storedReceipt: null;
      content: string;
      baseImage: string;
    }[];
    past: [];
    future: [];
  }>((resolve) => {
    resolveTransfer = resolve;
  });

  const transferredWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Old", exits: [] } },
    facts: { hero: "Draft fact" },
    quests: {},
  });
  const baseWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Base", exits: [] } },
    facts: {},
    quests: {},
  });
  const currentWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Updated in base", exits: [] } },
    facts: { gate: "New base fact" },
    quests: {},
  });

  const drafts = openProjectDrafts({
    projectId: "f04-transfer-rebase",
    lifetime: "life-1",
    journal: storage,
    currentImage: () => "img-2",
    read: (key) => (key === "world" ? currentWorld : undefined),
    transferFrom: {
      isReady: () => false,
      isBlocked: () => false,
      changes: () => [],
      synchronousTransferSnapshot: () => undefined,
      snapshotForTransfer: () => transferPromise,
      retire: async () => {},
      dispose: () => {},
    },
  });

  // Queue a rebase BEFORE snapshotForTransfer resolves (the exact F04 race window).
  drafts.rebase(
    { documentId: "img-1", world: baseWorld },
    { documentId: "img-2", world: currentWorld },
  );

  resolveTransfer({
    blocked: false,
    entries: [
      {
        key: "world",
        draftReceipt: "rcpt-1",
        storedReceipt: null,
        content: transferredWorld,
        baseImage: "img-1",
      },
    ],
    past: [],
    future: [],
  });

  await drafts.ready;
  const merged = JSON.parse(String(drafts.changes().find((c) => c.key === "world")?.content));
  assert.equal(merged.facts.hero, "Draft fact", "transferred user edit is preserved");
  assert.equal(
    merged.facts.gate,
    "New base fact",
    "in-flight rebase arriving during snapshotForTransfer is applied to transferred world draft",
  );
  drafts.dispose();
});
