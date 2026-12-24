import type { Page } from "@playwright/test";
import {
  configureAi,
  enterCreateMode,
  isolateStorage,
  openCreateAdventure,
  openWorkspacePicture,
  savedGameCard,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import { expect, test } from "./test.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { buildZip } from "../src/archive/zip.ts";

/** A browser that refuses to keep storage and counts how often it is asked. */
async function refusingBrowser(page: Page): Promise<() => number> {
  let asked = 0;
  await page.exposeFunction("storageAsked", () => {
    asked++;
  });
  await page.addInitScript(() => {
    StorageManager.prototype.persisted = () => Promise.resolve(false);
    StorageManager.prototype.persist = () =>
      (window as unknown as { storageAsked(): Promise<void> }).storageAsked().then(() => false);
  });
  await isolateStorage(page);
  await page.goto("/");
  return () => asked;
}

async function startBuilding(page: Page): Promise<void> {
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
}

async function importGame(page: Page): Promise<void> {
  const files = createStarterProject("boilerplate").files();
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "forest.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...files].map(([name, data]) => ({ name, data })))),
  });
  await expect(page.getByTestId("game-import-ready")).toContainText("forest");
}

test("the first game made asks the browser to keep it; startup, the tutorial and later games do not", async ({
  page,
}) => {
  const asked = await refusingBrowser(page);
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1);
  await page.getByTestId("btn-exit").click();
  expect(asked(), "the tutorial comes from the site").toBe(0);

  await startBuilding(page);
  await expect.poll(asked).toBe(1);
  await page.getByTestId("btn-exit").click();
  await expect(savedGameCard(page, "My adventure")).toBeVisible();

  await page.reload();
  await importGame(page);
  await expect(savedGameCard(page, "forest")).toBeVisible();
  expect(asked(), "a refusal is an answer").toBe(1);
});

test("the first game added asks the browser to keep it", async ({ page }) => {
  const asked = await refusingBrowser(page);
  await importGame(page);
  await expect.poll(asked).toBe(1);
  await importGame(page);
  await startBuilding(page);
  expect(asked()).toBe(1);
});

test("the first game made with AI asks the browser to keep it", async ({ page }) => {
  const asked = await refusingBrowser(page);
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-mop-jockey").click();
  await page.getByTestId("boot-game").click();
  await waitForRoom(page, 1);
  await expect.poll(asked).toBe(1);
});

test("the starter opened after a failed AI request asks the browser to keep it", async ({
  page,
}) => {
  const asked = await refusingBrowser(page);
  await page.route("**/api/openai/v1/responses", (route) =>
    route.fulfill({ status: 400, json: { error: { message: "Refused" } } }),
  );
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await openCreateAdventure(page);
  await page.getByTestId("template-mop-jockey").click();
  await page.getByTestId("boot-game").click();
  await expect(page.getByTestId("open-starter")).toBeVisible();
  expect(asked()).toBe(0);
  await page.getByTestId("open-starter").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect.poll(asked).toBe(1);
});

test("the first own copy of the tutorial asks the browser to keep it", async ({ page }) => {
  const asked = await refusingBrowser(page);
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1);
  await enterCreateMode(page);
  await openWorkspacePicture(page, 1);
  const studio = page.getByTestId("picture-studio");
  await studio.getByRole("searchbox", { name: "Filter items" }).fill("barrier");
  await studio.locator('[role="treeitem"][data-row]').first().click();
  await studio.getByRole("group", { name: /^Canvas/ }).focus();
  expect(asked()).toBe(0);
  await page.keyboard.press("ArrowUp");
  await workspaceUpdated(page);
  await expect(page.getByTestId("copy-created-note")).toBeVisible();
  await expect.poll(asked).toBe(1);
});

test("a person whose games are older than the question is asked once, when they open one", async ({
  page,
  context,
}) => {
  const asked = await refusingBrowser(page);
  await importGame(page);
  await expect.poll(asked).toBe(1);
  // The library as an earlier version left it: games, and no record of a question.
  await page.evaluate(() => localStorage.removeItem("monotio_agi.askedToKeep"));
  await page.reload();
  await expect(savedGameCard(page, "forest")).toBeVisible();
  expect(asked(), "Home asks nothing by itself").toBe(1);
  await savedGameCard(page, "forest").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await expect.poll(asked).toBe(2);

  await page.getByTestId("btn-exit").click();
  await savedGameCard(page, "forest").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  const second = await context.newPage();
  const askedInSecond = await refusingBrowser(second);
  await savedGameCard(second, "forest").getByTestId("btn-resume-cached").click();
  await waitForRoom(second, 1);
  expect(asked(), "a refusal is an answer").toBe(2);
  expect(askedInSecond(), "in every tab").toBe(0);
});
