import { expect, test } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  openWorkspaceAgent,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { providerReply } from "../../test/provider-stream.ts";

const CLOSED = "This stopped before it finished. Your work is kept.";

/** A starter game, and a provider that writes one step and then keeps the next reply back. */
async function workingAgent(page: Page) {
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await workspaceSaved(page);
  await openWorkspaceAgent(page);
  const requests: string[] = [];
  const answers = { ready: false };
  await page.context().route("**/api/anthropic/v1/messages*", async (route) => {
    const request = requests.push(route.request().postData() ?? "");
    const call =
      request === 1
        ? { name: "write_notes", input: { text: "The cellar floods at night." } }
        : { name: "finish", input: { testReasons: null } };
    if (request > 1 && !answers.ready) return; // The reply is still on its way.
    await route.fulfill(
      providerReply("anthropic", {
        id: `reply-${request}`,
        type: "message",
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `call-${request}`, ...call }],
        usage: { input_tokens: 0, output_tokens: 1000 },
      }),
    );
  });
  await page.getByTestId("agent-message").fill("Remember the flooded cellar");
  await page.getByTestId("agent-send").click();
  await expect.poll(() => requests.length).toBe(2);
  return { requests, answers };
}

test("work the Agent had done is still there after a reload, and Continue finishes it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const { requests, answers } = await workingAgent(page);
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await openWorkspaceAgent(page);
  await expect(page.getByTestId("agent-pause-reason")).toHaveText(CLOSED);
  await expect(page.getByTestId("agent-continue")).toHaveText("Continue");
  await page.screenshot({ path: test.info().outputPath("agent-after-reload-1280.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("agent-continue")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("agent-after-reload-390.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  answers.ready = true;
  await page.getByTestId("agent-continue").click();
  await expect(page.getByTestId("agent-pause-reason")).toBeHidden();
  await expect(page.getByRole("button", { name: /^Apply/ }).first()).toBeVisible();
  expect(requests[2]).toContain("The cellar floods at night.");
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await openWorkspaceAgent(page);
  await expect(page.getByRole("button", { name: /^Apply/ }).first()).toBeVisible();
  await expect(page.getByTestId("agent-pause-reason")).toHaveCount(0);
});

test("a second tab that opens the game gets the Agent's unfinished task, and Continue finishes it there", async ({
  page,
  context,
}) => {
  const { requests, answers } = await workingAgent(page);
  const second = await context.newPage();
  await second.setViewportSize({ width: 1280, height: 720 });
  await second.goto(page.url());
  await waitForRoom(second, 1, { coldBoot: true });
  await openWorkspaceAgent(second);
  await expect(second.getByTestId("agent-pause-reason")).toHaveText(CLOSED);
  await expect(second.getByTestId("agent-notice")).toHaveCount(0);
  await expect(page.getByTestId("other-tab-notice")).toBeVisible();
  await second.screenshot({ path: test.info().outputPath("agent-second-tab.png") });
  // The first tab can neither go on with the task nor discard it.
  const sent = requests.length;
  answers.ready = true;
  for (const name of ["Continue", "Discard"]) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.getByTestId("agent-error")).toHaveText(
      "This game is open in another tab. Press Take back to go on here.",
    );
  }
  await page.screenshot({ path: test.info().outputPath("agent-first-tab.png") });
  expect(requests.length).toBe(sent);
  await second.getByTestId("agent-continue").click();
  await expect(second.getByRole("button", { name: /^Apply/ }).first()).toBeVisible();
  expect(requests.length).toBeGreaterThan(sent);
  expect(requests.at(-1)).toContain("The cellar floods at night.");
});

test("Take back opens the game again with the task that waited in this tab", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const { requests, answers } = await workingAgent(page);
  await page.getByTestId("agent-stop").click();
  await expect(page.getByTestId("agent-pause-reason")).toHaveText("Stopped. Your work is kept.");
  const second = await context.newPage();
  await second.goto(page.url());
  await waitForRoom(second, 1, { coldBoot: true });
  const notice = page.getByTestId("other-tab-notice");
  await notice.getByRole("button", { name: "Take back", exact: true }).click();
  await expect(notice).toBeHidden();
  if (!(await page.getByTestId("agent-message").isVisible())) await openWorkspaceAgent(page);
  await expect(page.getByTestId("agent-pause-reason")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("agent-after-take-back.png") });
  answers.ready = true;
  await page.getByTestId("agent-continue").click();
  await expect(page.getByRole("button", { name: /^Apply/ }).first()).toBeVisible();
  expect(requests.at(-1)).toContain("The cellar floods at night.");
});
