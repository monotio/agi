import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  createAnthropicConversation,
  createLlmConversation,
  createOpenAiConversation,
} from "../src/agent/llmClient.ts";
import {
  ProviderRequestError,
  cleanProviderText,
  providerFailureDetail,
  providerFailureMessage,
  toProviderError,
  type ProviderFailureKind,
  type ProviderName,
} from "../src/agent/providerFailure.ts";

const headers = new Headers();

function anthropicApiError(status: number, type: string, message = "raw words"): Error {
  return Anthropic.APIError.generate(
    status,
    { type: "error", error: { type, message } },
    undefined,
    headers,
  );
}
function openAiApiError(status: number, code: string | null, message = "raw words"): Error {
  return OpenAI.APIError.generate(
    status,
    { error: { message, type: "invalid_request_error", code } },
    undefined,
    headers,
  );
}

const CASES: [string, ProviderName, () => Error, ProviderFailureKind][] = [
  ["anthropic 401", "anthropic", () => anthropicApiError(401, "authentication_error"), "key"],
  ["anthropic 403", "anthropic", () => anthropicApiError(403, "permission_error"), "permission"],
  ["anthropic 402", "anthropic", () => anthropicApiError(402, "billing_error"), "billing"],
  ["anthropic 404", "anthropic", () => anthropicApiError(404, "not_found_error"), "model"],
  ["anthropic 413", "anthropic", () => anthropicApiError(413, "request_too_large"), "too-large"],
  ["anthropic 429", "anthropic", () => anthropicApiError(429, "rate_limit_error"), "rate-limit"],
  ["anthropic 500", "anthropic", () => anthropicApiError(500, "api_error"), "unavailable"],
  ["anthropic 529", "anthropic", () => anthropicApiError(529, "overloaded_error"), "unavailable"],
  ["anthropic 400", "anthropic", () => anthropicApiError(400, "invalid_request_error"), "general"],
  [
    "anthropic context length",
    "anthropic",
    () =>
      anthropicApiError(
        400,
        "invalid_request_error",
        "prompt is too long: 1000001 tokens > 1000000 maximum",
      ),
    "too-large",
  ],
  [
    "anthropic offline",
    "anthropic",
    () => new Anthropic.APIConnectionError({ cause: new TypeError("Failed to fetch") }),
    "offline",
  ],
  ["anthropic timeout", "anthropic", () => new Anthropic.APIConnectionTimeoutError(), "timeout"],
  ["openai 401", "openai", () => openAiApiError(401, "invalid_api_key"), "key"],
  ["openai 403", "openai", () => openAiApiError(403, null), "permission"],
  ["openai quota as 429", "openai", () => openAiApiError(429, "insufficient_quota"), "billing"],
  ["openai 429", "openai", () => openAiApiError(429, "rate_limit_exceeded"), "rate-limit"],
  ["openai 404", "openai", () => openAiApiError(404, "model_not_found"), "model"],
  [
    "openai context length",
    "openai",
    () => openAiApiError(400, "context_length_exceeded"),
    "too-large",
  ],
  ["openai 503", "openai", () => openAiApiError(503, null), "unavailable"],
  ["openai 400", "openai", () => openAiApiError(400, null), "general"],
  [
    "openai offline",
    "openai",
    () => new OpenAI.APIConnectionError({ cause: new TypeError("Failed to fetch") }),
    "offline",
  ],
  ["openai timeout", "openai", () => new OpenAI.APIConnectionTimeoutError(), "timeout"],
];

for (const [name, provider, make, kind] of CASES)
  test(`${name} becomes a plain ${kind} message and keeps the raw text`, () => {
    const original = make();
    const sdk = provider === "anthropic" ? Anthropic : OpenAI;
    const mapped = toProviderError(original, provider, sdk);
    assert.ok(mapped instanceof ProviderRequestError, String(mapped));
    assert.equal(mapped.kind, kind);
    assert.equal(mapped.message, providerFailureMessage(kind, provider));
    assert.equal(mapped.raw, original.message);
    assert.equal(mapped.cause, original);
    assert.doesNotMatch(mapped.message, /\d{3}|\{|authentication_error|raw words/);
    assert.match(providerFailureDetail(mapped), /./);
  });

test("the messages say the cause and the next action", () => {
  assert.equal(
    providerFailureMessage("key", "openai"),
    "OpenAI did not accept your API key. Check it in AI settings.",
  );
  assert.match(providerFailureMessage("key", "anthropic"), /^Anthropic did not accept/);
});

test("Stop, local errors and already-mapped errors pass through unchanged", () => {
  const abort = new Anthropic.APIUserAbortError();
  assert.equal(toProviderError(abort, "anthropic", Anthropic), abort);
  const local = new Error("Agent task cancelled.");
  assert.equal(toProviderError(local, "openai", OpenAI), local);
  const mapped = new ProviderRequestError("key", "openai", "raw");
  assert.equal(toProviderError(mapped, "openai", OpenAI), mapped);
});

test("a 401 from each provider reaches the caller as a plain error", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: "invalid x-api-key" },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
  );
  for (const [create, provider] of [
    [createAnthropicConversation, "anthropic"],
    [createOpenAiConversation, "openai"],
  ] as const) {
    const conversation = create({ provider, model: "test", apiKey: "bad" });
    await assert.rejects(conversation.sendUserMessage("Hello"), (error: unknown) => {
      assert.ok(error instanceof ProviderRequestError);
      assert.equal(error.kind, "key");
      assert.equal(error.status, 401);
      assert.match(error.raw, /401/);
      assert.doesNotMatch(error.message, /401|invalid x-api-key/);
      return true;
    });
  }
});

test("the kept provider text names no key, organization or project", () => {
  const cases: [string, string][] = [
    [
      "Incorrect API key provided: made-up-key. You can find your API key online.",
      "Incorrect API key provided: [key]. You can find your API key online.",
    ],
    ["Incorrect API key provided: bana**nana.", "Incorrect API key provided: [key]."],
    ["Bad key sk-proj-********************wxyz.", "Bad key [key]."],
    ["Bad key sk-ant-api03-abcDEF_123-xyz!", "Bad key [key]!"],
    ["Bad key AIzaSyA1234567890abcdefg.", "Bad key [key]."],
    [
      "Rate limit reached for gpt in organization org-AbCd1234EfGh on requests.",
      "Rate limit reached for gpt in organization [organization] on requests.",
    ],
    ["Project proj_AbCd1234 has no access.", "Project [project] has no access."],
    [
      "API has not been used in project 123456789012 before.",
      "API has not been used in project [project] before.",
    ],
    [
      "Permission denied for consumer project_number:123456789012.",
      "Permission denied for consumer project_number:[project].",
    ],
    [
      "Organization 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0 is disabled.",
      "Organization [id] is disabled.",
    ],
    // Ordinary words and request ids stay readable.
    [
      "A low-risk-tolerant task-oriented request req_011CSHoEeqs5C35K2UUqR7Fy failed in 30 s.",
      "A low-risk-tolerant task-oriented request req_011CSHoEeqs5C35K2UUqR7Fy failed in 30 s.",
    ],
  ];
  for (const [raw, clean] of cases) assert.equal(cleanProviderText(raw, " made-up-key "), clean);
});

const ECHO = "Bad key made-up-key for org-AbCd1234EfGh";
for (const provider of ["anthropic", "openai", "gemini"] as const)
  test(`${provider} request errors keep the provider's words without the key`, async (t) => {
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          JSON.stringify(
            provider === "anthropic"
              ? { type: "error", error: { type: "authentication_error", message: ECHO } }
              : provider === "openai"
                ? { error: { message: ECHO, code: "invalid_api_key" } }
                : { error: { code: 401, message: ECHO, status: "UNAUTHENTICATED" } },
          ),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );
    const conversation = createLlmConversation({
      config: { provider, model: "test", apiKey: "made-up-key" },
    });
    await assert.rejects(conversation.sendUserMessage("Hello"), (error: unknown) => {
      assert.ok(error instanceof ProviderRequestError);
      assert.equal(error.kind, "key");
      assert.match(error.raw, /Bad key \[key\] for \[organization\]/);
      assert.doesNotMatch(providerFailureDetail(error), /made-up-key|AbCd1234/);
      return true;
    });
  });

test("an error inside a reply stream names no key", async (t) => {
  let events: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  const ask = () =>
    createLlmConversation({
      config: { provider: "openai", model: "test", apiKey: "made-up-key" },
    }).sendUserMessage("Hello");
  events = [{ type: "error", code: "server_error", message: ECHO, sequence_number: 0 }];
  await assert.rejects(ask(), (error: unknown) => {
    assert.ok(error instanceof ProviderRequestError);
    assert.equal(error.raw, "Bad key [key] for [organization]");
    return true;
  });
  events = [
    {
      type: "response.failed",
      sequence_number: 0,
      response: { id: "r", status: "failed", output: [], error: { message: ECHO } },
    },
  ];
  await assert.rejects(ask(), (error: unknown) => {
    assert.match(String(error), /Bad key \[key\] for \[organization\]/);
    return true;
  });
});
