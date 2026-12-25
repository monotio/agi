import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_IMAGE_MODELS,
  DEFAULT_MODELS,
  defaultModelEffort,
  IMAGE_MODEL_OPTIONS,
  MODEL_CAPABILITIES,
  MODEL_OPTIONS,
  modelEffortOptions,
  offeredModels,
} from "../../src/agent/modelEffort.ts";
import {
  AI_SETTINGS_KEY,
  copyAiSettings,
  keyEnding,
  loadAiSettings,
  resolveImageSettings,
  saveAiSettings,
  withStoredKeys,
  type AiSettings,
} from "../src/settings/aiSettings.ts";
import { OPENAI_IMAGE_MODELS } from "../src/studio/creative/openaiImageProvider.ts";
import { GEMINI_IMAGE_MODELS } from "../src/studio/creative/geminiImageProvider.ts";

class MemoryStorage {
  readonly values = new Map<string, string>();
  readonly reads: string[] = [];
  getItem(key: string): string | null {
    this.reads.push(key);
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const defaults = {
  openai: "gpt-default",
  anthropic: "claude-default",
  gemini: "gemini-default",
  stub: "offline-stub",
} as const;

test("settings load defaults when absent without writing storage", () => {
  const storage = new MemoryStorage();
  const loaded = loadAiSettings(storage, defaults, true);
  assert.equal(loaded.provider, "openai");
  assert.equal(loaded.profiles.openai.apiKey, "");
  assert.equal(loaded.profiles.anthropic.apiKey, "");
  assert.equal(loaded.profiles.anthropic.model, defaults.anthropic);
  assert.deepEqual(storage.reads, [AI_SETTINGS_KEY]);
  assert.equal(storage.values.size, 0, "loading writes no settings record");
});

test("an unparsable stored record is treated as absent when saving", () => {
  const storage = new MemoryStorage();
  storage.values.set(AI_SETTINGS_KEY, "{not json");
  const current = loadAiSettings(storage, defaults, true);
  assert.equal(current.profiles.openai.model, defaults.openai);
  saveAiSettings(storage, current);
  assert.deepEqual(JSON.parse(storage.values.get(AI_SETTINGS_KEY)!), current);
});

test("a stored model outside the allowed list falls back to the default model and effort", () => {
  const storage = new MemoryStorage();
  const stored = (openai: string, anthropic: string): string =>
    JSON.stringify({
      version: 1,
      provider: "openai",
      profiles: {
        openai: { model: openai, apiKey: "openai-secret", effort: "xhigh" },
        anthropic: { model: anthropic, apiKey: "anthropic-secret", effort: "max" },
        stub: { model: "offline-stub", apiKey: "", effort: "medium" },
      },
    });
  storage.values.set(AI_SETTINGS_KEY, stored("gpt-retired", "claude-kept"));
  const explicit = loadAiSettings(storage, defaults, true, {
    openai: ["gpt-current"],
    anthropic: ["claude-kept"],
    gemini: ["gemini-default"],
    stub: [],
  });
  assert.equal(explicit.profiles.openai.model, defaults.openai);
  assert.equal(explicit.profiles.openai.effort, defaultModelEffort(defaults.openai));
  assert.equal(explicit.profiles.openai.apiKey, "openai-secret", "the key outlives the model");
  assert.equal(explicit.profiles.anthropic.model, "claude-kept");
  assert.equal(explicit.profiles.anthropic.effort, "max");
  assert.equal(
    explicit.profiles.gemini.model,
    defaults.gemini,
    "legacy records without gemini load defaults",
  );
  assert.equal(explicit.profiles.gemini.apiKey, "");

  const shipped = MODEL_OPTIONS.openai.find((option) => option.id !== DEFAULT_MODELS.openai)!;
  storage.values.set(AI_SETTINGS_KEY, stored(shipped.id, "claude-retired"));
  const catalog = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.equal(catalog.profiles.openai.model, shipped.id);
  assert.equal(catalog.profiles.openai.effort, "xhigh");
  assert.equal(catalog.profiles.anthropic.model, DEFAULT_MODELS.anthropic);
  assert.equal(catalog.profiles.anthropic.effort, defaultModelEffort(DEFAULT_MODELS.anthropic));
});

test("somebody who chose GPT-6.2 Astra keeps it, and nobody else is offered it", () => {
  const storage = new MemoryStorage();
  const settings = loadAiSettings(storage, DEFAULT_MODELS, true);
  settings.profiles.openai = { model: "gpt-6.2-astra", apiKey: "openai-secret", effort: "high" };
  saveAiSettings(storage, settings);
  const chosen = loadAiSettings(storage, DEFAULT_MODELS, true).profiles.openai;
  assert.deepEqual(chosen, settings.profiles.openai);
  const offered = (model: string) => offeredModels(MODEL_OPTIONS.openai, model).map(({ id }) => id);
  assert.ok(offered(chosen.model).includes("gpt-6.2-astra"));
  assert.ok(offered(chosen.model).includes("gpt-6.3-astra"));
  assert.ok(!offered("gpt-6.3-astra").includes("gpt-6.2-astra"));
});

test("Claude starts with Opus 5.6, and a saved Opus 5.5 stays", () => {
  const storage = new MemoryStorage();
  const settings = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.equal(settings.profiles.anthropic.model, "claude-opus-5-6");
  settings.profiles.anthropic = { model: "claude-opus-5-5", apiKey: "secret", effort: "high" };
  saveAiSettings(storage, settings);
  assert.deepEqual(
    loadAiSettings(storage, DEFAULT_MODELS, true).profiles.anthropic,
    settings.profiles.anthropic,
  );
});

test("future AI settings are not interpreted or overwritten by an older app", () => {
  const storage = new MemoryStorage();
  const current = loadAiSettings(storage, defaults, true);
  const future = JSON.stringify({
    ...current,
    version: 2,
    profiles: {
      ...current.profiles,
      openai: { ...current.profiles.openai, apiKey: "future-secret" },
    },
  });
  storage.values.set("monotio_agi.aiSettings", future);
  assert.equal(loadAiSettings(storage, defaults, true).profiles.openai.apiKey, "");
  assert.throws(() => saveAiSettings(storage, current), /newer|unsupported|update/i);
  assert.equal(storage.values.get("monotio_agi.aiSettings"), future);
});

test("one atomic record keeps provider keys and models isolated", () => {
  const storage = new MemoryStorage();
  const settings: AiSettings = {
    version: 1,
    provider: "openai",
    profiles: {
      openai: { model: "gpt-picked", apiKey: "openai-secret", effort: "xhigh" },
      anthropic: { model: "claude-picked", apiKey: "anthropic-secret", effort: "high" },
      gemini: { model: "gemini-picked", apiKey: "gemini-secret", effort: "high" },
      stub: { model: "offline-stub", apiKey: "", effort: "medium" },
    },
  };
  saveAiSettings(storage, settings);

  const restored = loadAiSettings(storage, defaults, true, {
    openai: ["gpt-picked"],
    anthropic: ["claude-picked"],
    gemini: ["gemini-picked"],
    stub: [],
  });
  assert.deepEqual(restored, settings);
  assert.equal(storage.values.size, 1);
});

test("the app offers the current models, each with its published price and effort", () => {
  // Provider model pages and list prices at the time of this release.
  assert.deepEqual(
    MODEL_OPTIONS.anthropic.map((option) => option.id),
    [
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-fable-5-2",
      "claude-haiku-5-5",
    ],
  );
  assert.deepEqual(
    offeredModels(MODEL_OPTIONS.openai, DEFAULT_MODELS.openai).map((option) => option.id),
    ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"],
  );
  assert.deepEqual(
    MODEL_OPTIONS.gemini.map((option) => option.id),
    ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
  );
  assert.equal(DEFAULT_MODELS.anthropic, "claude-opus-5-6");
  assert.equal(DEFAULT_MODELS.openai, "gpt-6.2-sol");
  assert.equal(DEFAULT_MODELS.gemini, "gemini-4-neon");
  for (const model of ["claude-opus-5-6", "claude-opus-5-5"])
    assert.deepEqual(MODEL_CAPABILITIES[model]?.price, { input: 4, output: 20, cacheRead: 0.2 });
  // Sonnet lists cache reads at 5% of input ($0.10/M).
  for (const model of ["claude-sonnet-5-6", "claude-sonnet-5-5"])
    assert.deepEqual(MODEL_CAPABILITIES[model]?.price, { input: 2, output: 10, cacheRead: 0.1 });
  assert.deepEqual(MODEL_CAPABILITIES["claude-fable-5-2"]?.price, {
    input: 8,
    output: 40,
    cacheRead: 0.2,
  });
  // Haiku 5.5 has a second rate card for prompts over 100K tokens.
  assert.deepEqual(MODEL_CAPABILITIES["claude-haiku-5-5"]?.price, {
    input: 0.1,
    output: 0.5,
    longContext: { above: 100000, inputFactor: 5, outputFactor: 5 },
  });
  // GPT-6.2 Sol, Astra and 6.1 Terra list cache reads at 5% of input.
  assert.deepEqual(MODEL_CAPABILITIES["gpt-6.2-sol"]?.price, {
    input: 2,
    output: 10,
    longContext: { above: 272000, inputFactor: 2, outputFactor: 1.5 },
    cacheRead: 0.1,
  });
  for (const model of ["gpt-6.3-astra", "gpt-6.2-astra"])
    assert.deepEqual(MODEL_CAPABILITIES[model]?.price, {
      input: 8,
      output: 40,
      longContext: { above: 272000, inputFactor: 2, outputFactor: 1.5 },
      cacheRead: 0.4,
    });
  assert.deepEqual(MODEL_CAPABILITIES["gpt-6.1-terra"]?.price, {
    input: 1,
    output: 5,
    longContext: { above: 272000, inputFactor: 2, outputFactor: 1.5 },
    cacheRead: 0.05,
  });
  assert.deepEqual(MODEL_CAPABILITIES["gpt-6-luna"]?.price, {
    input: 0.1,
    output: 0.5,
    longContext: { above: 272000, inputFactor: 2, outputFactor: 1.5 },
  });
  // GPT-6.1 Terra and Luna accept none through max and default to medium.
  for (const id of ["gpt-6.1-terra", "gpt-6-luna"]) {
    assert.deepEqual(modelEffortOptions(id), ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.equal(defaultModelEffort(id), "medium");
  }
  // GPT-6.2 Sol and the Astras require reasoning: none is not offered.
  for (const id of ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-astra"]) {
    assert.deepEqual(modelEffortOptions(id), ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(defaultModelEffort(id), "medium");
  }
  assert.deepEqual(MODEL_CAPABILITIES["gemini-4-neon"]?.price, {
    input: 3,
    output: 15,
    cacheRead: 0.15,
  });
  assert.deepEqual(MODEL_CAPABILITIES["gemini-4-carbon"]?.price, {
    input: 4,
    output: 20,
    cacheRead: 0.2,
  });
  assert.deepEqual(MODEL_CAPABILITIES["gemini-4-hydrogen"]?.price, {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
  });
  // Gemini 4 Neon and Hydrogen offer low..xhigh (default high); Carbon offers low..high (default medium).
  for (const id of ["gemini-4-neon", "gemini-4-hydrogen"]) {
    assert.deepEqual(modelEffortOptions(id), ["low", "medium", "high", "xhigh"]);
    assert.equal(defaultModelEffort(id), "high");
  }
  assert.deepEqual(modelEffortOptions("gemini-4-carbon"), ["low", "medium", "high"]);
  assert.equal(defaultModelEffort("gemini-4-carbon"), "medium");
  for (const option of [
    ...MODEL_OPTIONS.anthropic,
    ...MODEL_OPTIONS.openai,
    ...MODEL_OPTIONS.gemini,
  ])
    assert.ok(MODEL_CAPABILITIES[option.id]?.price, `${option.id} has a known price`);
});

test("fresh settings default to GPT-6.2 Sol at medium without writing storage", () => {
  const storage = new MemoryStorage();
  const loaded = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.equal(loaded.provider, "openai");
  assert.equal(loaded.profiles.openai.model, "gpt-6.2-sol");
  assert.equal(loaded.profiles.openai.effort, "medium");
  assert.equal(storage.values.size, 0);
});

test("a stored GPT-6.1 Terra at effort none stays selected; GPT-6.2 Sol refuses none on save", () => {
  const storage = new MemoryStorage();
  storage.values.set(
    AI_SETTINGS_KEY,
    JSON.stringify({
      version: 1,
      provider: "openai",
      profiles: {
        openai: { model: "gpt-6.1-terra", apiKey: "openai-secret", effort: "none" },
        anthropic: { model: "claude-opus-5-5", apiKey: "", effort: "medium" },
        stub: { model: "offline-stub", apiKey: "", effort: "medium" },
      },
    }),
  );
  const loaded = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.equal(loaded.profiles.openai.model, "gpt-6.1-terra");
  assert.equal(loaded.profiles.openai.effort, "none");
  saveAiSettings(storage, loaded);
  assert.equal(
    (JSON.parse(storage.values.get(AI_SETTINGS_KEY)!) as AiSettings).profiles.openai.effort,
    "none",
  );
  assert.throws(
    () =>
      saveAiSettings(storage, {
        ...loaded,
        profiles: {
          ...loaded.profiles,
          openai: { ...loaded.profiles.openai, model: "gpt-6.2-sol", effort: "none" },
        },
      }),
    /supported reasoning effort/i,
  );
});

test("AI settings image model catalog matches the OpenAI and Gemini image providers", () => {
  assert.deepEqual(
    IMAGE_MODEL_OPTIONS.openai,
    Object.values(OPENAI_IMAGE_MODELS).map(({ id, label }) => ({ id, label })),
  );
  assert.deepEqual(
    IMAGE_MODEL_OPTIONS.gemini,
    Object.values(GEMINI_IMAGE_MODELS).map(({ id, label }) => ({ id, label })),
  );
  assert.equal(DEFAULT_IMAGE_MODELS.openai, "gpt-image-2.6-sunburst");
  assert.equal(DEFAULT_IMAGE_MODELS.gemini, "gemini-nano-banana-3");
});

test("explicit image provider and model persist across reloads, isolate copies, and reject invalid ids", () => {
  const storage = new MemoryStorage();
  const base = loadAiSettings(storage, DEFAULT_MODELS, true);
  base.provider = "openai";
  base.profiles.openai.apiKey = "openai-key";
  base.profiles.gemini.apiKey = "gemini-key";
  base.image = { provider: "gemini", model: "gemini-nano-banana-3" };

  saveAiSettings(storage, base);
  const restored = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.deepEqual(restored.image, { provider: "gemini", model: "gemini-nano-banana-3" });
  assert.deepEqual(resolveImageSettings(restored), {
    provider: "gemini",
    model: "gemini-nano-banana-3",
  });

  const copied = copyAiSettings(restored);
  copied.image!.model = "gemini-3-pro-image";
  assert.equal(restored.image?.model, "gemini-nano-banana-3");

  // Retired image model for a known provider falls back to that provider's default model.
  storage.values.set(
    AI_SETTINGS_KEY,
    JSON.stringify({ ...restored, image: { provider: "gemini", model: "gemini-retired-image" } }),
  );
  const fallback = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.deepEqual(fallback.image, { provider: "gemini", model: DEFAULT_IMAGE_MODELS.gemini });

  // Saving an unsupported image model fails validation.
  assert.throws(
    () =>
      saveAiSettings(storage, {
        ...restored,
        image: { provider: "gemini", model: "gpt-image-2.6-sunburst" },
      }),
    /supported image model/i,
  );
});

test("legacy records without an image choice resolve defaults from the active provider and saved keys", () => {
  const storage = new MemoryStorage();
  const fresh = loadAiSettings(storage, DEFAULT_MODELS, true);
  assert.equal(fresh.image, undefined);
  assert.deepEqual(resolveImageSettings(fresh), {
    provider: "openai",
    model: "gpt-image-2.6-sunburst",
  });

  fresh.provider = "anthropic";
  fresh.profiles.gemini.apiKey = "gemini-only";
  assert.deepEqual(resolveImageSettings(fresh), {
    provider: "gemini",
    model: "gemini-nano-banana-3",
  });

  fresh.profiles.openai.apiKey = "openai-key";
  fresh.provider = "gemini";
  assert.deepEqual(resolveImageSettings(fresh), {
    provider: "gemini",
    model: "gemini-nano-banana-3",
  });
});

test("settings that a full browser refuses fail with words a person can act on", () => {
  const storage = new MemoryStorage();
  const settings = loadAiSettings(storage, defaults, true);
  storage.setItem = () => {
    throw new DOMException(
      `Failed to execute 'setItem' on 'Storage': Setting the value of '${AI_SETTINGS_KEY}' exceeded the quota.`,
      "QuotaExceededError",
    );
  };
  assert.throws(
    () => saveAiSettings(storage, settings),
    (error) => String(error).startsWith("Your browser has no space left."),
  );
});

test("a saved key is named by its last four characters, and a short one not at all", () => {
  assert.equal(keyEnding("sk-placeholder-of-usual-length-1a2B"), "1a2B");
  assert.equal(keyEnding("  sk-placeholder-of-usual-length-1a2B\n"), "1a2B");
  assert.equal(keyEnding("a-short-placeholder"), "");
  assert.equal(keyEnding(""), "");
});

test("a key that another tab removed or saved is not undone by saving here", () => {
  const storage = new MemoryStorage();
  const opened = loadAiSettings(storage, defaults, true);
  opened.profiles.openai.apiKey = "removed elsewhere";
  opened.profiles.anthropic.apiKey = "replaced here";
  const elsewhere = copyAiSettings(opened);
  elsewhere.profiles.openai.apiKey = "";
  elsewhere.profiles.gemini.apiKey = "saved elsewhere";
  elsewhere.profiles.gemini.effort = "low";
  saveAiSettings(storage, elsewhere);

  const edited = copyAiSettings(opened);
  edited.profiles.anthropic.apiKey = "typed here";
  const saved = withStoredKeys(storage, opened, edited);
  assert.deepEqual(
    [saved.profiles.openai, saved.profiles.anthropic, saved.profiles.gemini].map(
      ({ apiKey }) => apiKey,
    ),
    ["", "typed here", "saved elsewhere"],
  );
  assert.equal(saved.profiles.gemini.effort, edited.profiles.gemini.effort, "only keys are merged");
});
