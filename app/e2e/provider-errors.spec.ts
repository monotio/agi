import { expect, test } from "./test.ts";
import type { Page } from "@playwright/test";
import { configureAi, enterPlayMode, isolateStorage, openWorkspaceAgent } from "./engineProbe.ts";
import { providerReply } from "../../test/provider-stream.ts";

async function saveKey(page: Page, key: string) {
  const dialog = page.getByTestId("ai-settings-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("api-key-input").fill(key);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
}

test("a rejected API key shows a plain sentence in the agent panel", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Key proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await openWorkspaceAgent(page);
  await page.route("**/api/anthropic/v1/messages*", (route) =>
    route.fulfill({
      status: 401,
      json: {
        type: "error",
        error: { type: "authentication_error", message: "invalid x-api-key" },
      },
    }),
  );
  await page.getByTestId("agent-message").fill("Add a lamp");
  await page.getByTestId("agent-send").click();
  const reason = page.getByTestId("agent-pause-reason");
  await expect(reason).toHaveText(
    "Anthropic did not accept your API key. Check it in AI settings.",
  );
  await expect(page.getByTestId("agent-error")).toHaveCount(0);
  await expect(page.getByTestId("agent-continue")).toHaveText("Try again");
  await expect(page.getByTestId("agent-pause-activity")).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.screenshot({ path: test.info().outputPath("agent-rejected-key.png") });
  // The card opens AI settings, and the task goes on with the key that is saved there.
  const keys: (string | undefined)[] = [];
  await page.unroute("**/api/anthropic/v1/messages*");
  await page.route("**/api/anthropic/v1/messages*", (route) => {
    keys.push(route.request().headers()["authorization"]);
    return route.fulfill(
      providerReply("anthropic", {
        id: "reply",
        type: "message",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "A lamp needs a room first." }],
        usage: { input_tokens: 0, output_tokens: 1 },
      }),
    );
  });
  await page.getByTestId("agent-pause-settings").click();
  await saveKey(page, "another-placeholder");
  await expect(reason).toBeVisible();
  await page.getByTestId("agent-continue").click();
  await expect(page.getByText("A lamp needs a room first.")).toBeVisible();
  expect(keys).toEqual(["Bearer another-placeholder"]);
});

test("a message that Claude declined stays in the chat and out of the next request", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await openWorkspaceAgent(page);
  const sent: string[] = [];
  await page.route("**/api/anthropic/v1/messages*", (route) => {
    const request = sent.push(route.request().postData()!);
    return route.fulfill(
      providerReply("anthropic", {
        id: `reply-${request}`,
        type: "message",
        role: "assistant",
        stop_reason: request === 1 ? "refusal" : "end_turn",
        content: [{ type: "text", text: request === 1 ? "Half a reply" : "The bridge is wooden." }],
        usage: { input_tokens: 0, output_tokens: 1 },
      }),
    );
  });
  const message = page.getByTestId("agent-message");
  await message.fill("Dig a pit");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-pause-reason")).toHaveText(
    "The model declined this request. Send a different message, or choose another model in AI settings.",
  );
  await message.fill("What is the bridge made of?");
  await page.getByTestId("agent-send").click();
  await expect(page.getByText("The bridge is wooden.")).toBeVisible();
  await expect(page.getByTestId("agent-pause-reason")).toHaveCount(0);
  await expect(page.getByText("Dig a pit", { exact: true })).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("What is the bridge made of?");
  expect(sent[1]).not.toMatch(/Dig a pit|Half a reply/);
  await page.screenshot({ path: test.info().outputPath("agent-declined-1280.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Dig a pit", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("agent-declined-390.png") });
});

test("a task that the model declined offers Continue once another model is chosen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await openWorkspaceAgent(page);
  const models: string[] = [];
  await page.route("**/api/anthropic/v1/messages*", (route) => {
    const request = models.push((route.request().postDataJSON() as { model: string }).model);
    return route.fulfill(
      providerReply("anthropic", {
        id: `reply-${request}`,
        type: "message",
        role: "assistant",
        stop_reason: request === 1 ? "refusal" : "end_turn",
        content: request === 1 ? [] : [{ type: "text", text: "A lamp needs a room first." }],
        usage: { input_tokens: 0, output_tokens: 1 },
      }),
    );
  });
  await page.getByTestId("agent-message").fill("Add a lamp");
  await page.getByTestId("agent-send").click();
  const reason = page.getByTestId("agent-pause-reason");
  await expect(reason).toHaveText(
    "The model declined this request. Send a different message, or choose another model in AI settings.",
  );
  await expect(page.getByTestId("agent-continue")).toHaveCount(0);
  await page.getByTestId("agent-pause-settings").click();
  const dialog = page.getByTestId("ai-settings-dialog");
  const other = await dialog
    .getByTestId("model-select")
    .locator("option:not(:checked)")
    .first()
    .getAttribute("value");
  await dialog.getByTestId("model-select").selectOption(other!);
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(reason).toHaveText("Stopped. Your work is kept.");
  await page.screenshot({ path: test.info().outputPath("agent-declined-other-model.png") });
  await page.getByTestId("agent-continue").click();
  await expect(page.getByText("A lamp needs a room first.")).toBeVisible();
  expect(models.at(-1)).toBe(other);
});

test("a question the provider could not answer offers Ask again in its place", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await enterPlayMode(page);
  await page.getByTestId("menu-agent").click();
  let fails = true;
  await page.route("**/api/anthropic/v1/messages*", (route) =>
    fails
      ? route.fulfill({
          status: 400,
          json: { type: "error", error: { type: "invalid_request_error", message: "No." } },
        })
      : route.fulfill(
          providerReply("anthropic", {
            id: "reply",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "You are in a meadow." }],
            usage: { input_tokens: 0, output_tokens: 1 },
          }),
        ),
  );
  await page.getByTestId("agent-message").fill("Where am I?");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-error")).toHaveText(
    "Anthropic could not complete the request. Try again.",
  );
  await expect(page.getByTestId("agent-error-activity")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("question-failed-1280.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath("question-failed-390.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  fails = false;
  await page.getByTestId("agent-ask-again").click();
  await expect(page.getByText("You are in a meadow.")).toBeVisible();
  await expect(page.getByTestId("agent-ask-again")).toHaveCount(0);
  await expect(page.getByText("Where am I?", { exact: true })).toHaveCount(1);
});

test("Create with AI that waits for a key opens AI settings and goes on with the new key", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  const keys: (string | undefined)[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    const request = keys.push(route.request().headers()["authorization"]);
    if (request === 2)
      return route.fulfill({
        status: 401,
        json: { error: { code: "invalid_api_key", message: "Incorrect API key provided." } },
      });
    if (request > 2) return; // The reply is still on its way.
    return route.fulfill(
      providerReply("openai", {
        id: "first",
        usage: { input_tokens: 1000, output_tokens: 200 },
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
  const dialog = page.getByRole("dialog", { name: "Make a new game" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Key proof");
  await dialog.getByRole("radio", { name: /Create with AI/i }).click();
  await page.getByTestId("template-knights-trial").click();
  await dialog.getByRole("button", { name: "Create with AI", exact: true }).click();
  await expect(page.getByTestId("agent-pause-reason")).toHaveText(
    "OpenAI did not accept your API key. Check it in AI settings.",
  );
  await page.screenshot({ path: test.info().outputPath("genesis-rejected-key-1280.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: test.info().outputPath("genesis-rejected-key-390.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByTestId("agent-pause-settings").click();
  await saveKey(page, "another-placeholder");
  await page.getByTestId("agent-continue").click();
  await expect.poll(() => keys.length).toBe(3);
  expect(keys[2]).toBe("Bearer another-placeholder");
  await expect(page.getByTestId("genesis-showreel")).toBeVisible();
});
