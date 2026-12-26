import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { providerReply } from "../../test/provider-stream.ts";
import {
  configureAi,
  enterPlayMode,
  isolateStorage,
  openAiSettings,
  openWorkspaceAgent,
  textHook,
  waitForRoom,
} from "./engineProbe.ts";

/** Everything a provider bills for; saving a new key asks for the model list, which is not. */
const MODEL_REQUESTS = /\/api\/(openai|anthropic)\/(?!v1\/models\?)/;

/** A saved key leaves its field empty and is named there by its last four characters. */
async function expectSavedKey(field: Locator, key: string): Promise<void> {
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("placeholder", `Saved key ends in ${key.slice(-4)}`);
}

/** The keys this browser has stored. */
const storedKeys = (page: Page) =>
  page.evaluate(() => {
    const { profiles } = JSON.parse(localStorage.getItem("monotio_agi.aiSettings")!) as {
      profiles: Record<string, { apiKey: string }>;
    };
    return Object.fromEntries(
      Object.entries(profiles).flatMap(([name, { apiKey }]) => (apiKey ? [[name, apiKey]] : [])),
    );
  });

test("one shared AI setup preserves the brief and keeps provider keys separate @phone", async ({
  page,
}) => {
  await isolateStorage(page);
  // Keep the Create card in place while clicking it on a first visit.
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  let providerCalls = 0;
  await page.route(MODEL_REQUESTS, async (route) => {
    providerCalls++;
    await route.abort();
  });
  await page.goto("/");
  const create = page.getByTestId("create-adventure-disclosure");
  await expect(create.getByTestId("api-key-input")).toHaveCount(0);
  await page.getByTestId("shelf-template-custom").click();
  await page.getByTestId("local-create-kind-ai").click();
  await page.getByTestId("template-custom").click();
  await expect(page.getByTestId("template-custom")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("local-create-title").fill("The Quiet Observatory");
  await page.getByTestId("custom-adventure-input").fill("Find the missing moon chart.");
  await page.getByTestId("connect-create-ai").click();
  const dialog = page.getByTestId("ai-settings-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("error-panel")).toHaveCount(0);
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("model-select").selectOption("gpt-6.2-sol");
  await expect(dialog.getByTestId("effort-select")).toHaveValue("medium");
  await dialog.getByTestId("api-key-input").fill("test-openai-key-for-1111");
  await dialog.getByTestId("effort-select").selectOption("low");
  await dialog.getByTestId("task-budget").fill("1.23");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("local-create-title")).toHaveValue("The Quiet Observatory");
  await expect(page.getByTestId("custom-adventure-input")).toHaveValue(
    "Find the missing moon chart.",
  );
  expect(providerCalls).toBe(0);

  await openAiSettings(page);
  await dialog.getByTestId("provider-select").selectOption("anthropic");
  await expect(dialog.getByTestId("api-key-input")).toHaveValue("");
  await expect(dialog.getByTestId("api-key-input")).not.toHaveAttribute("placeholder");
  await dialog.getByTestId("api-key-input").fill("test-anthropic-key-for-2222");
  await dialog.getByTestId("effort-select").selectOption("medium");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await page.getByTestId("create-adventure-close").click();
  await openAiSettings(page);
  await expect(dialog.getByTestId("provider-select")).toHaveValue("anthropic");
  await expectSavedKey(dialog.getByTestId("api-key-input"), "test-anthropic-key-for-2222");
  await expect(dialog.getByTestId("effort-select")).toHaveValue("medium");
  await expect(dialog.getByTestId("task-budget")).toHaveValue("1.23");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await expectSavedKey(dialog.getByTestId("api-key-input"), "test-openai-key-for-1111");
  await expect(dialog.getByTestId("effort-select")).toHaveValue("low");
  await dialog.getByTestId("api-key-input").fill("discard-this-edit");
  await dialog.getByTestId("ai-settings-cancel").click();
  await openAiSettings(page);
  await expect(dialog.getByTestId("provider-select")).toHaveValue("anthropic");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await expectSavedKey(dialog.getByTestId("api-key-input"), "test-openai-key-for-1111");
  await expect(dialog.getByTestId("effort-select")).toHaveValue("low");
  expect(await storedKeys(page)).toEqual({
    openai: "test-openai-key-for-1111",
    anthropic: "test-anthropic-key-for-2222",
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(dialog.getByTestId("ai-settings-save")).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: test.info().outputPath(`ai-settings-${width}.png`) });
  }
  expect(providerCalls).toBe(0);
});

test("AI settings pause only their own game interaction and preserve the agent draft @phone", async ({
  page,
}) => {
  await isolateStorage(page);
  let providerCalls = 0;
  await page.route(MODEL_REQUESTS, async (route) => {
    providerCalls++;
    await route.abort();
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(0);
  const before = await textHook(page);
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await expect(dialog).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  await dialog.getByTestId("api-key-input").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  expect((await textHook(page)).egoX).toBe(before.egoX);
  await expect(page.getByTestId("settings-menu")).toBeFocused();

  await enterPlayMode(page);
  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("agent-open-ai-settings")).toBeEnabled();
  await openAiSettings(page);
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  await dialog.getByTestId("effort-select").selectOption("low");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await page.getByTestId("agent-message").fill("Where should I look next?");
  await openAiSettings(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await expect(page.getByTestId("agent-message")).toHaveValue("Where should I look next?");
  await expect(page.getByTestId("settings-menu")).toBeFocused();
  expect((await textHook(page)).paused).toBe(true);
  expect(providerCalls).toBe(0);
  await page.getByTestId("agent-panel-close").click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
});

test("typing in the Agent survives a delayed AI settings close event @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterPlayMode(page);
  await page.getByTestId("menu-agent").click();
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  // Deliver the queued native close after the player has started typing.
  await dialog.evaluate((element) => {
    element.addEventListener("close", (event) => event.stopImmediatePropagation(), {
      capture: true,
      once: true,
    });
  });
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  const message = page.getByTestId("agent-message");
  await message.focus();
  await page.keyboard.type("Inspect ");
  await dialog.dispatchEvent("close");
  await page.keyboard.type("the hero view");
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("Inspect the hero view");
  await expect(page.getByTestId("agent-send")).toBeEnabled();
});

test("AI settings settle a pending Agent attachment before saving @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  let providerCalls = 0;
  await page.route(MODEL_REQUESTS, async (route) => {
    providerCalls++;
    await route.abort();
  });
  const controller = Promise.withResolvers<void>();
  const controllerRequested = Promise.withResolvers<void>();
  const attachment = Promise.withResolvers<void>();
  const attachmentRequested = Promise.withResolvers<void>();
  await page.route("**/src/authoring/useAuthoringController.ts", async (route) => {
    controllerRequested.resolve();
    await controller.promise;
    await route.continue();
  });
  await page.route("**/src/agent/workspaceAgent.ts", async (route) => {
    attachmentRequested.resolve();
    await attachment.promise;
    await route.continue();
  });
  try {
    await page.goto("/");
    await page.getByTestId("catalog-play-adventure-department").click();
    await waitForRoom(page, 1, { coldBoot: true });
    await enterPlayMode(page);
    await page.getByTestId("menu-agent").click();
    await controllerRequested.promise;
    await openAiSettings(page);
    const dialog = page.getByTestId("ai-settings-dialog");
    await dialog.getByTestId("provider-select").selectOption("openai");
    await dialog.getByTestId("api-key-input").fill("test-attachment-key-for-3333");
    await dialog.getByTestId("effort-select").selectOption("low");
    controller.resolve();
    await attachmentRequested.promise;
    await dialog.getByTestId("ai-settings-save").click();
    await expect(dialog.getByTestId("ai-settings-save")).toBeDisabled();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"))).toBeNull();
    expect(providerCalls).toBe(0);
    attachment.resolve();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("agent-message")).toBeEnabled();
    await openAiSettings(page);
    await expectSavedKey(dialog.getByTestId("api-key-input"), "test-attachment-key-for-3333");
    expect(providerCalls).toBe(0);
  } finally {
    controller.resolve();
    attachment.resolve();
  }
});

test("AI settings save while the Agent answers, and count from its next task @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  const requestStarted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const authorizations: string[] = [];
  const efforts: string[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    authorizations.push(route.request().headers()["authorization"]!);
    const { reasoning } = route.request().postDataJSON() as { reasoning: { effort: string } };
    efforts.push(reasoning.effort);
    requestStarted.resolve();
    await answer.promise;
    await route.fulfill(
      providerReply("openai", {
        id: `held-settings-${authorizations.length}`,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Read the mural." }],
          },
        ],
      }),
    );
  });
  try {
    await page.goto("/");
    await openAiSettings(page);
    const dialog = page.getByTestId("ai-settings-dialog");
    await dialog.getByTestId("provider-select").selectOption("openai");
    await dialog.getByTestId("api-key-input").fill("test-original-key-for-3333");
    await dialog.getByTestId("effort-select").selectOption("low");
    await expect(dialog.getByTestId("ai-task-running")).toHaveCount(0);
    await dialog.getByTestId("ai-settings-save").click();
    await expect(dialog).toBeHidden();
    await page.getByTestId("catalog-play-adventure-department").click();
    await waitForRoom(page, 1, { coldBoot: true });
    await enterPlayMode(page);
    await page.getByTestId("menu-agent").click();
    await expect(page.getByTestId("agent-message")).toBeEnabled();
    await page.getByTestId("agent-message").fill("Where next?");
    await page.getByTestId("agent-send").click();
    await requestStarted.promise;
    await openAiSettings(page);
    await expect(dialog.getByTestId("ai-task-running")).toHaveText(
      "The current task keeps its model and budget.",
    );
    await page.screenshot({ path: test.info().outputPath("settings-task-1280.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: test.info().outputPath("settings-task-390.png") });
    await page.setViewportSize({ width: 1280, height: 720 });
    await dialog.getByTestId("api-key-input").fill("test-next-key-for-4444");
    await dialog.getByTestId("effort-select").selectOption("high");
    await dialog.getByTestId("ai-settings-save").click();
    await expect(dialog).toBeHidden();
    expect(await storedKeys(page)).toEqual({ openai: "test-next-key-for-4444" });
    answer.resolve();
    await expect(page.getByTestId("agent-conversation")).toContainText("Read the mural.");
    await expect(page.getByTestId("agent-task-controls")).toBeHidden();
    await openAiSettings(page);
    await expect(dialog.getByTestId("ai-task-running")).toHaveCount(0);
    await expectSavedKey(dialog.getByTestId("api-key-input"), "test-next-key-for-4444");
    await dialog.getByTestId("ai-settings-cancel").click();
    await page.getByTestId("agent-message").fill("What else?");
    await page.getByTestId("agent-send").click();
    await expect.poll(() => authorizations.length).toBe(2);
    expect(authorizations).toEqual([
      "Bearer test-original-key-for-3333",
      "Bearer test-next-key-for-4444",
    ]);
    expect(efforts).toEqual(["low", "high"]);
  } finally {
    answer.resolve();
  }
});

test("a rejected settings write preserves the next Agent request @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  const authorizations: string[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    authorizations.push(route.request().headers()["authorization"]!);
    await route.fulfill(
      providerReply("openai", {
        id: `settings-storage-${authorizations.length}`,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Read the mural." }],
          },
        ],
      }),
    );
  });
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-stored-key-for-3333");
  await dialog.getByTestId("effort-select").selectOption("low");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  const saved = await page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"));
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterPlayMode(page);
  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await openAiSettings(page);
  await dialog.getByTestId("api-key-input").fill("test-refused-storage-key");
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "monotio_agi.aiSettings") {
        Storage.prototype.setItem = setItem;
        throw new DOMException("Settings storage refused the write.", "QuotaExceededError");
      }
      setItem.call(this, key, value);
    };
  });
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("Your browser has no space left.");
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"))).toBe(saved);
  await dialog.getByTestId("ai-settings-cancel").click();
  await openAiSettings(page);
  await expectSavedKey(dialog.getByTestId("api-key-input"), "test-stored-key-for-3333");
  await dialog.getByTestId("ai-settings-cancel").click();
  await page.getByTestId("agent-message").fill("Where next?");
  await page.getByTestId("agent-send").click();
  await expect.poll(() => authorizations.length).toBeGreaterThan(0);
  expect(authorizations.every((value) => value === "Bearer test-stored-key-for-3333")).toBe(true);
});

test("changing the shared provider affects the next agent request without losing the conversation @phone", async ({
  page,
}) => {
  await isolateStorage(page);
  const requests: { provider: string; body: string }[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests.push({ provider: "openai", body: route.request().postData()! });
    await route.fulfill(
      providerReply("openai", {
        id: "shared-ai-openai",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "The mural is unfinished." }],
          },
        ],
      }),
    );
  });
  await page.route("**/api/anthropic/v1/messages*", async (route) => {
    requests.push({ provider: "anthropic", body: route.request().postData()! });
    await route.fulfill(
      providerReply("anthropic", {
        id: "shared-ai-anthropic",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Try examining its frame." }],
      }),
    );
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterPlayMode(page);
  await page.getByTestId("menu-agent").click();
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  await dialog.getByTestId("effort-select").selectOption("low");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await page.getByTestId("agent-message").fill("What is wrong with the mural?");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-conversation")).toContainText("The mural is unfinished.");
  await expect(page.getByTestId("agent-task-controls")).toBeHidden();
  await openAiSettings(page);
  await dialog.getByTestId("provider-select").selectOption("anthropic");
  await expect(dialog.getByTestId("api-key-input")).toHaveValue("");
  await dialog.getByTestId("api-key-input").fill("test-anthropic-key");
  await dialog.getByTestId("effort-select").selectOption("medium");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  expect(requests).toHaveLength(1);
  await expect(page.getByTestId("agent-conversation")).toContainText("The mural is unfinished.");
  await page.getByTestId("agent-message").fill("What should I try next?");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-conversation")).toContainText("Try examining its frame.");
  expect(requests.map((request) => request.provider)).toEqual(["openai", "anthropic", "anthropic"]);
  expect(requests[1]!.body).toContain("What is wrong with the mural?");
  expect(requests[1]!.body).toContain("The mural is unfinished.");
  expect(requests[1]!.body).toContain("What should I try next?");
  expect(JSON.parse(requests[1]!.body).tools).toEqual([]);
  expect(requests[2]!.body).toContain("Try examining its frame.");
  expect(requests[2]!.body).toContain("What should I try next?");
  expect(JSON.parse(requests[2]!.body).output_config.effort).toBe("medium");
  expect(JSON.parse(requests[0]!.body).reasoning.effort).toBe("low");
  expect(JSON.parse(requests[1]!.body).output_config.effort).toBe("medium");
});

test("AI settings and Connect AI open while the Agent is still opening", async ({ page }) => {
  await isolateStorage(page);
  // Hold the opening's first engine query, so the Agent stays in its opening phase.
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    const post = Worker.prototype.postMessage;
    let holding = false;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      const message = args[0] as { type?: string } | undefined;
      if (holding && message?.type === "state") {
        holding = false;
        held.push(() => (post as (...a: unknown[]) => void).apply(this, args));
        return;
      }
      (post as (...a: unknown[]) => void).apply(this, args);
    } as typeof Worker.prototype.postMessage;
    Object.assign(window, {
      holdNextStateQuery: () => void (holding = true),
      releaseHeldQueries: () => held.splice(0).forEach((send) => send()),
    });
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterPlayMode(page);
  await page.evaluate(() =>
    (window as never as { holdNextStateQuery(): void }).holdNextStateQuery(),
  );
  await page.getByTestId("menu-agent").click();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.powerUp.busy)).toBe(true);

  // The Agent has not finished opening: both entry points still reach the dialog.
  const dialog = page.getByTestId("ai-settings-dialog");
  await expect(page.getByTestId("agent-open-ai-settings")).toBeEnabled();
  await page.getByTestId("agent-open-ai-settings").click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.getByTestId("settings-menu").click();
  await expect(page.getByTestId("open-ai-settings")).toBeEnabled();
  await page.getByTestId("open-ai-settings").click();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  await dialog.getByTestId("ai-settings-save").click();
  // Saving waits for the opening, which still waits for the held query.
  await page.evaluate(() =>
    (window as never as { releaseHeldQueries(): void }).releaseHeldQueries(),
  );
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("agent-message")).toBeEnabled();
});

// A worker that never answers the opening's engine query cannot hold Save: the query gives up
// after its timeout, the settings apply and the Agent opens again with them.
test("AI settings save while the game never answers the Agent's opening", async ({ page }) => {
  await isolateStorage(page);
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    let dropping = false;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) {
      const message = args[0] as { type?: string } | undefined;
      if (dropping && message?.type === "state") {
        dropping = false;
        return;
      }
      (post as (...a: unknown[]) => void).apply(this, args);
    } as typeof Worker.prototype.postMessage;
    Object.assign(window, { dropNextStateQuery: () => void (dropping = true) });
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterPlayMode(page);
  await page.evaluate(() =>
    (window as never as { dropNextStateQuery(): void }).dropNextStateQuery(),
  );
  await page.getByTestId("menu-agent").click();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.powerUp.busy)).toBe(true);
  const dialog = page.getByTestId("ai-settings-dialog");
  await page.getByTestId("agent-open-ai-settings").click();
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  await dialog.getByTestId("ai-settings-save").click();
  // The engine query gives up after 5 s (workerQueries.ts).
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("Google Gemini settings persist and stream an agent reply via x-goog-api-key", async ({
  page,
}) => {
  await isolateStorage(page);
  let capturedKey: string | null = null;
  let capturedThinking: unknown;
  await page.route("**/api/gemini/v1beta/models/*:streamGenerateContent*", async (route) => {
    const req = route.request();
    capturedKey = req.headers()["x-goog-api-key"] ?? null;
    const body = req.postDataJSON() as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    capturedThinking = body.generationConfig?.thinkingConfig;
    await route.fulfill(
      providerReply("gemini", {
        responseId: "resp-gem-e2e",
        modelVersion: "gemini-4-neon",
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "Gemini sees the lobby clearly." }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 200,
          thoughtsTokenCount: 100,
          cachedContentTokenCount: 0,
        },
      }),
    );
  });

  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Gemini check");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();

  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("gemini");
  await expect(dialog.getByTestId("model-select")).toHaveValue("gemini-4-neon");
  await expect(dialog.getByTestId("effort-select")).toHaveValue("high");
  await dialog.getByTestId("api-key-input").fill("test-gemini-key");
  await dialog.getByTestId("effort-select").selectOption("xhigh");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();

  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel.getByTestId("agent-message")).toBeEnabled();
  await panel.getByTestId("agent-message").fill("Describe this room.");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel).toContainText("Gemini sees the lobby clearly.");
  expect(capturedKey).toBe("test-gemini-key");
  expect(capturedThinking).toEqual({ thinkingLevel: "XHIGH" });
});

test("a model that a newer one replaced stays with the player who chose it", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  const models = dialog.getByTestId("model-select");
  const labels = () => models.locator("option").allInnerTexts();
  expect(await labels()).toEqual(["GPT-6.2 Sol", "GPT-6.3 Astra", "GPT-6.1 Terra", "GPT-6 Luna"]);
  await models.selectOption("gpt-6.3-astra");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();

  // The choice an earlier release saved.
  await page.evaluate(() => {
    const key = "monotio_agi.aiSettings";
    localStorage.setItem(key, localStorage.getItem(key)!.replace("gpt-6.3-astra", "gpt-6.2-astra"));
  });
  await page.reload();
  await openAiSettings(page);
  await expect(models).toHaveValue("gpt-6.2-astra");
  await models.selectOption("gpt-6.3-astra");
  expect(await labels()).toContain("GPT-6.2 Astra");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await openAiSettings(page);
  await expect(models).toHaveValue("gpt-6.3-astra");
  expect(await labels()).not.toContain("GPT-6.2 Astra");
});

test("AI settings lets you choose an image provider and model separately from the agent", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Mixed providers");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();

  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key");
  // Same provider shares the agent API key instead of repeating the input.
  await expect(dialog.getByTestId("image-provider-select")).toHaveValue("openai");
  await expect(dialog.getByTestId("image-model-select")).toHaveValue("gpt-image-2.6-sunburst");
  await expect(dialog.getByTestId("image-key-shared")).toContainText("Uses your OpenAI API key.");
  await expect(dialog.getByTestId("image-api-key-input")).toHaveCount(0);

  // Switching Images to Google Gemini defaults to Nano Banana 3 and reveals its API key input.
  await dialog.getByTestId("image-provider-select").selectOption("gemini");
  await expect(dialog.getByTestId("image-model-select")).toHaveValue("gemini-nano-banana-3");
  await expect(dialog.getByTestId("image-api-key-link")).toHaveAttribute(
    "href",
    "https://aistudio.google.com/apikey",
  );
  await dialog.getByTestId("image-api-key-input").fill("test-gemini-image-key-4444");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();

  // Create → Picture → Generate starts on Gemini Nano Banana 3 even though the agent uses OpenAI.
  await page.getByTestId("part-room:1:picture:1").click();
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page.getByTestId("generate-key")).toBeHidden();
  await page.getByTestId("generate-options").click();
  await expect(page.getByTestId("generate-model")).toHaveValue("gemini-nano-banana-3");

  // Updating the default image model in AI settings persists and updates an open Generate panel.
  await openAiSettings(page);
  await expect(dialog.getByTestId("provider-select")).toHaveValue("openai");
  await expect(dialog.getByTestId("image-provider-select")).toHaveValue("gemini");
  await expect(dialog.getByTestId("image-model-select")).toHaveValue("gemini-nano-banana-3");
  await expectSavedKey(dialog.getByTestId("image-api-key-input"), "test-gemini-image-key-4444");
  await dialog.getByTestId("image-model-select").selectOption("gemini-3-pro-image");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("generate-model")).toHaveValue("gemini-3-pro-image");
});

test("a key is checked when it is saved, and a wrong one is not kept @webkit-desktop @phone", async ({
  page,
}, testInfo) => {
  if (!testInfo.project.name.includes("iphone"))
    await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  const checks: string[] = [];
  let status = 401;
  await page.route("**/api/openai/v1/models?*", (route) => {
    checks.push(route.request().headers()["authorization"]!);
    return route.fulfill({
      status,
      json: status === 200 ? {} : { error: { code: "invalid_api_key", message: "No." } },
    });
  });
  const stored = () => page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"));
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("banana");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "OpenAI did not accept this key. Copy it again and save.",
  );
  await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("key-refused.png") });
  expect(await stored()).toBeNull();

  status = 200;
  await dialog.getByTestId("api-key-input").fill("a-good-key");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  expect(await stored()).toContain("a-good-key");

  // The same key again asks nobody.
  await openAiSettings(page);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  expect(checks).toEqual(["Bearer banana", "Bearer a-good-key"]);
});

test("a wrong key for one provider does not stop the right key for another", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.route("**/api/openai/v1/models?*", (route) =>
    route.fulfill({ status: 401, json: { error: { code: "invalid_api_key", message: "No." } } }),
  );
  await page.route("**/api/gemini/v1beta/models?*", (route) => route.fulfill({ json: {} }));
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  const provider = dialog.getByTestId("provider-select");
  const key = dialog.getByTestId("api-key-input");
  await provider.selectOption("openai");
  await key.fill("a-google-key-of-length-5555");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "OpenAI did not accept this key. Copy it again and save.",
  );

  await provider.selectOption("gemini");
  await key.fill("a-google-key-of-length-5555");
  await dialog.getByTestId("ai-settings-save").click();
  const note = dialog.getByTestId("ai-settings-note");
  await expect(note).toHaveText("Saved. OpenAI did not accept its key, so that key was left out.");
  await expect(note).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("other-key-refused.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(note).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("other-key-refused-390.png") });

  // What was typed stays in its field until the dialog closes.
  await provider.selectOption("openai");
  await expect(key).toHaveValue("a-google-key-of-length-5555");
  await dialog.getByTestId("ai-settings-cancel").click();
  await openAiSettings(page);
  await expect(provider).toHaveValue("gemini");
  await expectSavedKey(key, "a-google-key-of-length-5555");
  await provider.selectOption("openai");
  await expect(key).toHaveValue("");
  await expect(key).not.toHaveAttribute("placeholder");
});

test("a key that cannot be checked is saved, and the dialog says so until Done @webkit-desktop @phone", async ({
  page,
}, testInfo) => {
  if (!testInfo.project.name.includes("iphone"))
    await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.route("**/api/anthropic/v1/models?*", (route) => route.abort());
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("anthropic");
  await dialog.getByTestId("api-key-input").fill("an-offline-key");
  await dialog.getByTestId("ai-settings-save").click();
  const note = dialog.getByTestId("ai-settings-note");
  await expect(note).toHaveText(
    "Saved. Anthropic could not be reached, so the key was not checked.",
  );
  await expect(note).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByTestId("ai-settings-cancel")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("key-unchecked.png") });
  if (!testInfo.project.name.includes("iphone")) {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(note).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("key-unchecked-390.png") });
  }
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"))).toContain(
    "an-offline-key",
  );
  // A change after that can be saved like any other.
  await dialog.getByTestId("effort-select").selectOption("low");
  await expect(note).toHaveCount(0);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await openAiSettings(page);
  await expect(dialog.getByTestId("effort-select")).toHaveValue("low");
});

test("a saved key is never shown, and Remove key forgets it at once @phone", async ({
  page,
}, testInfo) => {
  const phone = testInfo.project.name.includes("iphone");
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  const key = dialog.getByTestId("api-key-input");
  const image = dialog.getByTestId("image-api-key-input");
  const openAiKey = "test-openai-key-for-1a2B";
  const geminiKey = "test-gemini-key-for-3c4D";

  // Show works for what is typed.
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("image-provider-select").selectOption("gemini");
  await key.fill(openAiKey);
  await expect(key).toHaveAttribute("type", "password");
  await dialog.getByRole("button", { name: "Show API key" }).click();
  await expect(key).toHaveAttribute("type", "text");
  await image.fill(geminiKey);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();

  // A saved key is named by its ending, and nothing in the page holds the rest of it.
  await openAiSettings(page);
  await expectSavedKey(key, openAiKey);
  await expectSavedKey(image, geminiKey);
  await expect(dialog.getByTestId("api-key-toggle")).toHaveCount(0);
  await expect(dialog.getByTestId("image-api-key-toggle")).toHaveCount(0);
  const held = () =>
    page.evaluate(() =>
      [
        document.documentElement.outerHTML,
        ...[...document.querySelectorAll("input")].map((input) => input.value),
      ].join("\n"),
    );
  expect(await held()).not.toMatch(/test-(openai|gemini)-key/);
  for (const field of [key, image]) {
    await field.scrollIntoViewIfNeeded();
    await expect(field).toBeInViewport({ ratio: 1 });
  }
  await image.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("image-key-saved.png") });
  await key.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("key-saved.png") });

  // Typing another key brings Show back, for that key.
  await key.fill("another");
  await expect(dialog.getByTestId("api-key-remove")).toHaveCount(0);
  await expect(key).toHaveAttribute("type", "password");
  await dialog.getByTestId("api-key-toggle").click();
  await expect(key).toHaveAttribute("type", "text");
  await key.fill("");

  // Removing needs no Save, and an unsaved choice beside it stays unsaved.
  await dialog.getByTestId("effort-select").selectOption("max");
  await dialog.getByRole("button", { name: "Remove key for OpenAI" }).click();
  await expect(dialog.getByTestId("api-key-note")).toHaveText(
    "The key is removed from this browser. To turn it off everywhere, delete it at OpenAI.",
  );
  await expect(key).toBeFocused();
  await expect(key).not.toHaveAttribute("placeholder");
  await expect(key).toHaveAttribute("type", "password");
  expect(await storedKeys(page)).toEqual({ gemini: geminiKey });
  await expect(dialog.getByTestId("effort-select")).toHaveValue("max");
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.aiSettings"))).not.toContain(
    '"max"',
  );
  await expect(dialog.getByTestId("ai-settings-save")).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByTestId("api-key-note")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("key-removed.png") });

  await dialog.getByRole("button", { name: "Remove key for Google Gemini" }).click();
  await expect(image).toBeFocused();
  expect(await storedKeys(page)).toEqual({});
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.reload();
  await openAiSettings(page);
  await expect(key).not.toHaveAttribute("placeholder");
  await expect(dialog.getByTestId("api-key-note")).toHaveText(
    "Saved in this browser and sent only to OpenAI with each request. OpenAI bills your account for each request.",
  );
});

test("a key removed in one tab is not put back by saving in another", async ({ page, context }) => {
  await isolateStorage(page);
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("provider-select").selectOption("openai");
  await dialog.getByTestId("api-key-input").fill("test-openai-key-for-1a2B");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await openAiSettings(page);

  const other = await context.newPage();
  await other.goto("/");
  await openAiSettings(other);
  await other.getByTestId("api-key-remove").click();
  await expect.poll(() => storedKeys(other)).toEqual({});

  await dialog.getByTestId("effort-select").selectOption("low");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  expect(await storedKeys(page)).toEqual({});
  await openAiSettings(page);
  await expect(dialog.getByTestId("effort-select")).toHaveValue("low");
  await expect(dialog.getByTestId("api-key-input")).not.toHaveAttribute("placeholder");
});

test("a key removed in one tab stays removed when a save in another ends later", async ({
  page,
  context,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-openai-key-for-1a2B" });
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  await page.route("**/api/gemini/v1beta/models?*", async (route) => {
    asked.resolve();
    await answer.promise;
    await route.fulfill({ json: {} });
  });
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("image-provider-select").selectOption("gemini");
  await dialog.getByTestId("image-api-key-input").fill("test-gemini-key-for-3c4D");
  await dialog.getByTestId("ai-settings-save").click();
  await asked.promise;

  const other = await context.newPage();
  await other.goto("/");
  await openAiSettings(other);
  await other.getByTestId("api-key-remove").click();
  await expect.poll(() => storedKeys(other)).toEqual({});
  // The first tab shows it at once, while its own save still waits.
  await expect(dialog.getByTestId("api-key-input")).not.toHaveAttribute("placeholder");

  answer.resolve();
  await expect(dialog).toBeHidden();
  expect(await storedKeys(page)).toEqual({ gemini: "test-gemini-key-for-3c4D" });
});

test("a task stops when another tab removes its key, and goes on with the key saved there", async ({
  page,
  context,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-first-key-for-1a2B" });
  await openWorkspaceAgent(page);
  const keys: (string | undefined)[] = [];
  const release = Promise.withResolvers<void>();
  await page.route("**/api/anthropic/v1/messages*", async (route) => {
    if (keys.push(route.request().headers()["authorization"]) === 1) await release.promise;
    await route
      .fulfill(
        providerReply("anthropic", {
          id: `reply-${keys.length}`,
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "A lamp needs a room first." }],
          usage: { input_tokens: 0, output_tokens: 1 },
        }),
      )
      .catch(() => {}); // The first request was stopped.
  });
  await page.getByTestId("agent-message").fill("Add a lamp");
  await page.getByTestId("agent-send").click();
  await expect.poll(() => keys.length).toBe(1);

  const other = await context.newPage();
  await other.goto("/");
  await openAiSettings(other);
  await other.getByTestId("api-key-remove").click();
  const reason = page.getByTestId("agent-pause-reason");
  await expect(reason).toContainText("Stopped");
  release.resolve();
  await page.screenshot({ path: testInfo.outputPath("key-removed-elsewhere.png") });
  await page.getByTestId("agent-continue").click();
  await expect(reason).toHaveText(
    "The Anthropic API key is missing. Add it in AI settings, then try again.",
  );
  expect(keys).toHaveLength(1);

  await other.getByTestId("api-key-input").fill("test-second-key-for-5e6F");
  await other.getByTestId("ai-settings-save").click();
  await expect(other.getByTestId("ai-settings-dialog")).toBeHidden();
  await page.getByTestId("agent-continue").click();
  await expect(page.getByText("A lamp needs a room first.")).toBeVisible();
  expect(keys).toEqual(["Bearer test-first-key-for-1a2B", "Bearer test-second-key-for-5e6F"]);
});

test("a task stops when another tab removes its key, also after another provider was saved", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-first-key-for-1a2B" });
  await openWorkspaceAgent(page);
  let requests = 0;
  // No answer comes; the request ends when the task stops.
  await page.route("**/api/anthropic/v1/messages*", () => void requests++);
  await page.route("**/api/openai/v1/responses", (route) =>
    route.fulfill(
      providerReply("openai", {
        id: "next",
        usage: { input_tokens: 0, output_tokens: 1 },
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "A lamp needs a room first." }],
          },
        ],
      }),
    ),
  );
  await page.getByTestId("agent-message").fill("Add a lamp");
  await page.getByTestId("agent-send").click();
  await expect.poll(() => requests).toBe(1);
  await configureAi(page, { provider: "openai", key: "test-second-key-for-5e6F" });
  await expect(page.getByTestId("agent-stop")).toBeVisible();

  const other = await context.newPage();
  await other.goto("/");
  await openAiSettings(other);
  await other.getByTestId("provider-select").selectOption("anthropic");
  await other.getByTestId("api-key-remove").click();
  await expect.poll(() => storedKeys(other)).toEqual({ openai: "test-second-key-for-5e6F" });
  await expect(page.getByTestId("agent-pause-reason")).toHaveText("Stopped. Your work is kept.");
  await page.getByTestId("agent-continue").click();
  await expect(page.getByText("A lamp needs a room first.")).toBeVisible();
  expect(requests).toBe(1);
});

test("Create with AI stops when another tab removes its key", async ({ page, context }) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-openai-key-for-1a2B" });
  let requests = 0;
  // No answer comes; the request ends when the task stops.
  await page.route("**/api/openai/v1/responses", () => void requests++);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-ai").click();
  await page.getByTestId("template-custom").click();
  await page.getByRole("textbox", { name: "Your idea" }).fill("Find a blue lantern.");
  await page.getByTestId("boot-game").click();
  await expect.poll(() => requests).toBe(1);

  const other = await context.newPage();
  await other.goto("/");
  await openAiSettings(other);
  await other.getByTestId("api-key-remove").click();
  await expect(page.getByTestId("agent-pause-reason")).toContainText("Stopped");
  // Nothing was made yet, so there is nothing to wait with.
  await page.getByTestId("agent-continue").click();
  await expect(page.getByTestId("error-panel")).toContainText(
    "The OpenAI API key is missing. Add it in AI settings, then try again.",
  );
  expect(requests).toBe(1);
});

for (const size of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
])
  test(`a new game that stopped, or reached its budget, goes on with another model at ${size.width}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(size);
    await isolateStorage(page);
    await page.goto("/");
    await configureAi(page, {
      provider: "openai",
      key: "test-openai-key-for-1a2B",
      model: "gpt-6.2-sol",
      budget: 1,
    });
    const models: string[] = [];
    await page.route("**/api/openai/v1/responses", async (route) => {
      const { model } = route.request().postDataJSON() as { model: string };
      const request = models.push(model);
      if (request !== 2) return; // The reply is still on its way.
      await route.fulfill(
        providerReply("openai", {
          id: "over-budget",
          // More than one budget of $1, and less than the two that Continue makes of it.
          usage: { input_tokens: 0, output_tokens: 30_000 },
          output: [
            {
              type: "function_call",
              call_id: "words",
              name: "write_words",
              arguments: JSON.stringify({ words: [{ word: "lamp", id: 20 }] }),
            },
          ],
        }),
      );
    });
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-ai").click();
    await page.getByTestId("template-custom").click();
    await page.getByRole("textbox", { name: "Your idea" }).fill("Find a blue lantern.");
    await page.getByTestId("boot-game").click();
    await expect.poll(() => models.length).toBe(1);

    const reason = page.getByTestId("agent-pause-reason");
    const chooseModel = async (model: string) => {
      await page.getByTestId("agent-pause-settings").click();
      const dialog = page.getByTestId("ai-settings-dialog");
      await dialog.getByTestId("model-select").selectOption(model);
      await dialog.getByTestId("ai-settings-save").click();
      await expect(dialog).toBeHidden();
      await page.getByTestId("agent-continue").click();
    };
    await page.getByTestId("agent-stop").click();
    await expect(reason).toContainText("Stopped");
    await page.screenshot({ path: testInfo.outputPath(`new-game-stopped-${size.width}.png`) });
    await chooseModel("gpt-6.3-astra");
    await expect(reason).toContainText("Budget reached");
    await page.screenshot({ path: testInfo.outputPath(`new-game-budget-${size.width}.png`) });
    await chooseModel("gpt-6.2-sol");
    await expect.poll(() => models).toEqual(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-sol"]);
  });

test("a task whose key is removed waits for the next key", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-first-key-for-1a2B" });
  await openWorkspaceAgent(page);
  const keys: (string | undefined)[] = [];
  const release = Promise.withResolvers<void>();
  await page.route("**/api/anthropic/v1/messages*", async (route) => {
    if (keys.push(route.request().headers()["authorization"]) === 1) await release.promise;
    await route
      .fulfill(
        providerReply("anthropic", {
          id: `reply-${keys.length}`,
          type: "message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "A lamp needs a room first." }],
          usage: { input_tokens: 0, output_tokens: 1 },
        }),
      )
      .catch(() => {}); // The first request was stopped.
  });
  await page.getByTestId("agent-message").fill("Add a lamp");
  await page.getByTestId("agent-send").click();
  await expect.poll(() => keys.length).toBe(1);

  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("api-key-remove").click();
  await expect(dialog.getByTestId("api-key-note")).toContainText("The key is removed");
  const reason = page.getByTestId("agent-pause-reason");
  await expect(reason).toContainText("Stopped");
  release.resolve();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(reason).toContainText("Stopped");
  await expect(page.getByTestId("agent-open-ai-settings")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("waiting-task-key-removed.png") });

  await page.getByTestId("agent-continue").click();
  await expect(reason).toHaveText(
    "The Anthropic API key is missing. Add it in AI settings, then try again.",
  );
  await expect(page.getByTestId("agent-error")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("waiting-task-key-missing.png") });
  expect(keys).toHaveLength(1);

  await page.getByTestId("agent-pause-settings").click();
  await dialog.getByTestId("api-key-input").fill("test-second-key-for-5e6F");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await page.getByTestId("agent-continue").click();
  await expect(page.getByText("A lamp needs a room first.")).toBeVisible();
  expect(keys).toEqual(["Bearer test-first-key-for-1a2B", "Bearer test-second-key-for-5e6F"]);
});
