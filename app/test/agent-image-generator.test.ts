import { test } from "node:test";
import assert from "node:assert/strict";
import { loadAiSettings, type AiSettings } from "../src/settings/aiSettings.ts";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { AgentCancelledError, AgentRun, type AgentRunState } from "../src/agent/agentRun.ts";
import { beginProviderTask } from "../src/agent/providerBudget.ts";
import {
  configuredImageModelLabel,
  createAgentImageGenerator,
  hasConfiguredImageGenerator,
} from "../src/agent/agentImageGenerator.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";

function makeSettings(overrides?: Partial<AiSettings>): AiSettings {
  const base = loadAiSettings({ getItem: () => null, setItem: () => {} }, DEFAULT_MODELS, false);
  return { ...base, ...overrides };
}

function samplePngBytes(): Uint8Array {
  const rgba = new Uint8Array(8 * 8 * 4).fill(255);
  return encodePngRgba(8, 8, rgba);
}

test("hasConfiguredImageGenerator checks the active Images provider key", () => {
  const empty = makeSettings();
  assert.equal(hasConfiguredImageGenerator(empty), false);
  assert.equal(configuredImageModelLabel(empty), null);

  const anthropicOnly = makeSettings({
    provider: "anthropic",
    profiles: {
      ...empty.profiles,
      anthropic: { ...empty.profiles.anthropic, apiKey: "sk-ant-test" },
    },
  });
  assert.equal(hasConfiguredImageGenerator(anthropicOnly), false);
  assert.equal(configuredImageModelLabel(anthropicOnly), null);

  const withGemini = makeSettings({
    provider: "anthropic",
    image: { provider: "gemini", model: "gemini-nano-banana-3" },
    profiles: {
      ...empty.profiles,
      gemini: { ...empty.profiles.gemini, apiKey: "AIza-test-secret" },
    },
  });
  assert.equal(hasConfiguredImageGenerator(withGemini), true);
  assert.equal(configuredImageModelLabel(withGemini), "Gemini Nano Banana 3");

  const withOpenAi = makeSettings({
    provider: "openai",
    profiles: {
      ...empty.profiles,
      openai: { ...empty.profiles.openai, apiKey: "sk-test" },
    },
  });
  assert.equal(configuredImageModelLabel(withOpenAi), "GPT Image 2.6 Sunburst");
});

test("createAgentImageGenerator sends Gemini Nano Banana 3 requests, tracks spend without double-counting, and scrubs secrets", async () => {
  const empty = makeSettings();
  const secret = "AIza-super-secret-key-999";
  const settings = makeSettings({
    provider: "gemini",
    image: { provider: "gemini", model: "gemini-nano-banana-3" },
    profiles: {
      ...empty.profiles,
      gemini: { ...empty.profiles.gemini, apiKey: secret },
    },
  });

  const png = samplePngBytes();
  const b64 = Buffer.from(png).toString("base64");
  const seenBodies: Record<string, unknown>[] = [];
  let failAuth = false;

  const mockFetch: typeof fetch = async (_url, init) => {
    seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    if (failAuth) {
      return new Response(
        JSON.stringify({ error: { status: "UNAUTHENTICATED", message: `Bad key ${secret}` } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: "image/png", data: b64 } }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 1120,
          thoughtsTokenCount: 100,
          totalTokenCount: 1420,
          promptTokensDetails: [{ modality: "TEXT", tokenCount: 200 }],
          candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const states: number[] = [];
  const run = new AgentRun("gemini-4-neon", (s) => states.push(s.reportedSpent), 5);
  const generator = createAgentImageGenerator({
    settings: () => settings,
    run: () => run,
    fetch: mockFetch,
    decodeImage: async () => ({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).fill(255) }),
  });

  assert.equal(generator.provider, "gemini");
  assert.equal(generator.model, "gemini-nano-banana-3");
  assert.equal(generator.supportsTransparency, true);

  const outcome = await run.run(() =>
    generator.generate({
      toolName: "generate_view_art",
      kind: "generate",
      role: "character",
      prompt: "A tiny hero",
      size: "1024x1024",
      quality: "medium",
      transparent: true,
    }),
  );

  assert.equal(outcome.ok, true);
  const genCfg = seenBodies[0]?.["generationConfig"] as Record<string, unknown>;
  const imgCfg = genCfg?.["imageConfig"] as Record<string, unknown>;
  assert.equal(imgCfg?.["background"], "TRANSPARENT");

  // Spend: (200 * 1.5 + 1120 * 30 + 100 * 7.5) / 1e6 = $0.03465
  const expectedUsd = (200 * 1.5 + 1120 * 30 + 100 * 7.5) / 1_000_000;
  const snap = run.snapshot();
  assert.ok(Math.abs(snap.reportedSpent - expectedUsd) < 1e-9);
  assert.ok(Math.abs(snap.spent - expectedUsd) < 1e-9);

  // Error scrubs secret key cleanly.
  failAuth = true;
  const errOutcome = await run.run(() =>
    generator.generate({
      toolName: "generate_picture_art",
      kind: "generate",
      role: "room",
      prompt: "A room",
      size: "1536x1024",
      quality: "medium",
      transparent: false,
    }),
  );
  assert.equal(errOutcome.ok, false);
  if (!errOutcome.ok) {
    assert.ok(!errOutcome.error.includes(secret), "API key must never leak into tool errors");
    assert.match(errOutcome.error, /\[key\]/);
    assert.equal(
      errOutcome.notice,
      "Gemini Nano Banana 3 made no image. Google Gemini did not accept your API key. Check it in AI settings.",
    );
  }
});

test("an image the provider refuses has a line for the creator", async () => {
  const empty = makeSettings();
  const generator = createAgentImageGenerator({
    settings: () =>
      makeSettings({
        image: { provider: "gemini", model: "gemini-nano-banana-3" },
        profiles: {
          ...empty.profiles,
          gemini: { ...empty.profiles.gemini, apiKey: "test-placeholder" },
        },
      }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          error: { status: "INVALID_ARGUMENT", message: "blocked" },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      ),
  });
  const outcome = await generator.generate({
    toolName: "generate_picture_art",
    kind: "generate",
    role: "room",
    prompt: "A room",
    size: "1536x1024",
    quality: "medium",
    transparent: false,
  });
  assert.ok(!outcome.ok);
  assert.equal(outcome.notice, "Gemini Nano Banana 3 refused to draw an image.");
});

test("cancelling AgentRun aborts in-flight image fetch and throws AgentCancelledError", async () => {
  const empty = makeSettings();
  const settings = makeSettings({
    provider: "gemini",
    image: { provider: "gemini", model: "gemini-nano-banana-3" },
    profiles: {
      ...empty.profiles,
      gemini: { ...empty.profiles.gemini, apiKey: "AIza-cancel-test" },
    },
  });

  let aborted = false;
  const run = new AgentRun("gemini-4-neon", () => {}, 5);
  const generator = createAgentImageGenerator({
    settings: () => settings,
    run: () => run,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
        run.cancel();
      }),
    decodeImage: async () => ({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4) }),
  });

  await assert.rejects(
    () =>
      run.run(() =>
        generator.generate({
          toolName: "generate_picture_art",
          kind: "generate",
          role: "room",
          prompt: "A castle",
          size: "1536x1024",
          quality: "medium",
          transparent: false,
        }),
      ),
    AgentCancelledError,
  );
  assert.equal(aborted, true, "cancelling run must abort in-flight image HTTP fetch");
});

test("gpt-image-2 falls back to opaque background, paused checkpoint cancel throws AgentCancelledError, and Stop never re-bills", async () => {
  const empty = makeSettings();
  const openaiGpt2 = makeSettings({
    provider: "openai",
    image: { provider: "openai", model: "gpt-image-2" },
    profiles: {
      ...empty.profiles,
      openai: { ...empty.profiles.openai, apiKey: "sk-test-gpt2" },
    },
  });

  const gen2 = createAgentImageGenerator({ settings: () => openaiGpt2 });
  assert.equal(gen2.supportsTransparency, false, "gpt-image-2 is opaque-only");

  // Paused at budget checkpoint -> cancel throws AgentCancelledError (never swallowed as { ok: false }).
  let fetchCalls = 0;
  const run = new AgentRun("gemini-4-neon", () => {}, 0.01);
  const gemSettings = makeSettings({
    provider: "gemini",
    image: { provider: "gemini", model: "gemini-nano-banana-3" },
    profiles: {
      ...empty.profiles,
      gemini: { ...empty.profiles.gemini, apiKey: "AIza-pause-test" },
    },
  });
  const gemGen = createAgentImageGenerator({
    settings: () => gemSettings,
    run: () => run,
    fetch: async () => {
      fetchCalls++;
      return new Response("{}", { status: 200 });
    },
    decodeImage: async () => ({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4) }),
  });

  await assert.rejects(
    () =>
      run.run(async () => {
        run.recordImageSpend({ amount: 0.02, priceKnown: true, incomplete: false });
        queueMicrotask(() => run.cancel());
        await gemGen.generate({
          toolName: "generate_picture_art",
          kind: "generate",
          role: "room",
          prompt: "A castle",
          size: "1536x1024",
          quality: "medium",
          transparent: false,
        });
      }),
    AgentCancelledError,
  );
  assert.equal(fetchCalls, 0, "cancelled before checkpoint must never hit the provider");

  // priceKnown resets cleanly on a fresh run, and combined LLM + image spend accumulates accurately.
  beginProviderTask(5);
  const run2 = new AgentRun("gemini-4-neon", () => {}, 5);
  await run2.run(async () => {
    run2.recordImageSpend({ amount: 0, priceKnown: false, incomplete: true });
    assert.equal(run2.snapshot().priceKnown, false);
  });
  await run2.run(async () => {
    assert.equal(run2.snapshot().priceKnown, true, "priceKnown resets on a fresh run");
    run2.recordUsage({ input: 1000, output: 100, cachedInput: 0, cacheWriteInput: 0 });
    const afterLlm = run2.snapshot().reportedSpent;
    run2.recordImageSpend({ amount: 0.05, priceKnown: true, incomplete: false });
    assert.ok(Math.abs(run2.snapshot().reportedSpent - (afterLlm + 0.05)) < 1e-9);
    assert.ok(Math.abs(run2.snapshot().spent - (afterLlm + 0.05)) < 1e-9);
  });
});

function makeGeminiSettings(apiKey: string): AiSettings {
  const empty = makeSettings();
  return makeSettings({
    provider: "gemini",
    image: { provider: "gemini", model: "gemini-nano-banana-3" },
    profiles: {
      ...empty.profiles,
      gemini: { ...empty.profiles.gemini, apiKey },
    },
  });
}

test("submitted image failure without usage marks usageIncomplete while missing-key refusal does not", async () => {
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

test("cancelling an active AgentRun during image decode throws AgentCancelledError and retains recorded spend", async () => {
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

  const pngBase64 = Buffer.from(samplePngBytes()).toString("base64");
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
