import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { expect, test } from "./test.ts";
import {
  configureAi,
  isolateStorage,
  openCreateAdventure,
  openWorkspaceAgent,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";

test.use({ viewport: { width: 1280, height: 720 } });

const documents = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .model.capture()
      .documents(),
  );

async function startGame(page: Page): Promise<void> {
  await page.goto("/");
  await openCreateAdventure(page);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await openWorkspaceAgent(page);
}
async function send(page: Page): Promise<void> {
  await page.getByTestId("agent-message").fill("Add a welcome sign");
  await page.getByTestId("agent-send").click();
}
async function shots(page: Page, name: string): Promise<void> {
  for (const size of [
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    await page.setViewportSize(size);
    await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`${name}-${size.width}.png`),
      animations: "disabled",
      scale: "css",
    });
  }
}

test("a first request after Create with AI goes into the game, and Undo beside it brings the game back after a reload", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-custom").click();
  await page.getByTestId("custom-adventure-input").fill("A small stub adventure.");
  await page.getByTestId("boot-game").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await waitForRoom(page, 1);
  await workspaceSaved(page);
  const before = await documents(page);

  await openWorkspaceAgent(page);
  await send(page);
  const undo = page.getByRole("button", { name: "Undo this", exact: true });
  await expect(undo).toBeVisible();
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied automatically");
  await expect(page.getByTestId("agent-approve")).toHaveCount(0);
  expect(await documents(page)).not.toEqual(before);
  await shots(page, "applied");
  await workspaceSaved(page);

  await page.reload();
  await waitForRoom(page, 1);
  await openWorkspaceAgent(page);
  await undo.click();
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Undone");
  expect(await documents(page)).toEqual(before);
});

test("turned off, the Agent asks before each change, also after a reload, in the next game and in another tab", async ({
  page,
  context,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await startGame(page);
  const toggle = page.getByRole("switch", { name: /^Apply changes automatically/ });
  const settings = page.getByRole("button", { name: "Agent settings", exact: true });
  await settings.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await workspaceSaved(page);

  await page.reload();
  await waitForRoom(page, 1);
  await openWorkspaceAgent(page);
  await settings.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");

  await startGame(page);
  const before = await documents(page);
  await send(page);
  await expect(page.getByTestId("agent-review-waiting").first()).toHaveText("Not applied yet");
  await expect(page.getByTestId("agent-approve")).toBeEnabled();
  expect(await documents(page)).toEqual(before);
  await shots(page, "waiting");

  const other = await context.newPage();
  await startGame(other);
  await other.getByRole("button", { name: "Agent settings", exact: true }).click();
  await expect(other.getByRole("switch", { name: /^Apply changes automatically/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
});
