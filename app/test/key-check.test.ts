/** A key is checked with its provider when it is saved, and only a clear refusal stops the save. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DEFAULT_MODELS } from "../../src/agent/modelEffort.ts";
import { loadAiSettings, type AiSettings } from "../src/settings/aiSettings.ts";
import { checkChangedKeys, checkKey } from "../src/settings/keyCheck.ts";

const WRONG = {
  anthropic: { status: 401, body: { error: { type: "authentication_error" } } },
  openai: { status: 401, body: { error: { code: "invalid_api_key", message: "Incorrect key." } } },
  gemini: { status: 400, body: { error: { details: [{ reason: "API_KEY_INVALID" }] } } },
} as const;
const NAMES = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Google Gemini" } as const;
const PROVIDERS = ["anthropic", "openai", "gemini"] as const;

/** Answer each request with this status, and keep what was asked. */
function answer(t: TestContext, status: number, body: unknown = {}) {
  const asked: { url: string; headers: Headers }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, headers: new Headers(init.headers) });
    return new Response(JSON.stringify(body), { status });
  });
  return asked;
}
function settings(keys: Partial<Record<(typeof PROVIDERS)[number], string>>): AiSettings {
  const next = loadAiSettings({ getItem: () => null, setItem() {} }, DEFAULT_MODELS, false);
  for (const provider of PROVIDERS) next.profiles[provider].apiKey = keys[provider] ?? "";
  return next;
}
const check = (keys: Parameters<typeof settings>[0]) =>
  checkChangedKeys(settings({}), settings(keys));

for (const provider of PROVIDERS) {
  test(`${provider}: a wrong key is refused, and a right one needs no words`, async (t) => {
    answer(t, WRONG[provider].status, WRONG[provider].body);
    assert.deepEqual(await check({ [provider]: "banana" }), {
      refusal: `${NAMES[provider]} did not accept this key. Copy it again and save.`,
      note: "",
    });
    const asked = answer(t, 200);
    assert.deepEqual(await check({ [provider]: " good-key " }), { refusal: "", note: "" });
    assert.equal(asked.length, 1);
    assert.match(asked[0]!.url, /^https:\/\/[^/]+\/v1(beta)?\/models\?(limit|pageSize)=1$/);
    assert.ok([...asked[0]!.headers.values()].some((value) => /^(Bearer )?good-key$/.test(value)));
  });

  test(`${provider}: a key that cannot be checked is saved, and the note says so`, async (t) => {
    for (const status of [429, 500, 529]) {
      const asked = answer(t, status);
      assert.deepEqual(await check({ [provider]: "a-key" }), {
        refusal: "",
        note: `Saved. ${NAMES[provider]} could not be reached, so the key was not checked.`,
      });
      assert.equal(asked.length, 1, "a check is never repeated");
    }
    answer(t, 403, { error: { message: "Missing scopes: api.model.read" } });
    assert.deepEqual(await check({ [provider]: "a-key" }), {
      refusal: "",
      note: `Saved. ${NAMES[provider]} did not let this key be checked.`,
    });
  });
}

test("a key with limited permissions is never taken for a wrong one", async (t) => {
  answer(t, 401, { error: { message: "You have insufficient permissions for this operation." } });
  assert.equal(await checkKey("openai", "restricted-key"), "unchecked");
});

test(
  "no connection and no answer in time both leave the key unchecked",
  { timeout: 5000 },
  async (t) => {
    t.mock.method(globalThis, "fetch", async () =>
      Promise.reject(new TypeError("Failed to fetch")),
    );
    assert.equal(await checkKey("openai", "a-key"), "unreachable");
    // Node does not wait for the time limit alone.
    const page = setInterval(() => {}, 1000);
    t.after(() => clearInterval(page));
    t.mock.method(
      globalThis,
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("too late"))),
        ),
    );
    assert.equal(await checkKey("openai", "a-key", 1), "unreachable");
  },
);

test("text that cannot be a key is refused without a request", async (t) => {
  const asked = answer(t, 200);
  for (const text of ["my key", "nyckel-å", "line\nbreak"])
    assert.equal(await checkKey("anthropic", text), "refused");
  assert.equal(asked.length, 0);
});

test("only keys that changed are checked, each once", async (t) => {
  const asked = answer(t, 200);
  const before = settings({ openai: "kept", anthropic: "old", gemini: "gone" });
  await checkChangedKeys(before, settings({ openai: "kept", anthropic: "new" }));
  assert.deepEqual(
    asked.map(({ url }) => new URL(url).host),
    ["api.anthropic.com"],
  );
});
