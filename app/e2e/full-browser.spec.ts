import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { readGameZip } from "../src/archive/gameZip.ts";
import { DEADLINES } from "./deadlines.ts";
import { test, expect } from "./test.ts";
import {
  agentActivity,
  configureAi,
  isolateStorage,
  openLibraryActions,
  savedGameCard,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { open, start } from "./pictureWorkspaceShared.ts";
import { workspaceDocument } from "./workspaceShared.ts";

// Chromium refuses each write past the site's share of the disk, with an error that has a name
// and no message. The share is made small here, and another database fills it to the last byte.

async function limitStorage(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const { origin } = new URL(test.info().project.use.baseURL!);
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 8_000_000 });
}

async function fillStorage(page: Page): Promise<void> {
  const refusal = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("filler");
      request.onupgradeneeded = () => request.result.createObjectStore("rows");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const add = (size: number) =>
      new Promise<DOMException | null>((resolve) => {
        const bytes = new Uint8Array(size);
        for (let at = 0; at < size; at += 65_536)
          crypto.getRandomValues(bytes.subarray(at, at + 65_536));
        const transaction = database.transaction("rows", "readwrite");
        transaction.objectStore("rows").add(bytes, crypto.randomUUID());
        transaction.oncomplete = () => resolve(null);
        transaction.onabort = () => resolve(transaction.error);
      });
    let error: DOMException | null = null;
    for (const size of [400_000, 50_000, 5_000, 500, 50, 1])
      do error = await add(size);
      while (error === null);
    database.close();
    return [error?.name, error?.message];
  });
  expect(refusal).toEqual(["QuotaExceededError", ""]);
}

test("an edit made on a full browser is shown as not saved until there is room", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await limitStorage(page);
  await start(page);
  await open(page, "part-notes");
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toBeVisible();
  await workspaceSaved(page);

  await fillStorage(page);
  await notes.fill("Written on a full browser");
  await expect(page.getByTestId("workspace-saved")).toHaveText("Could not save. Retry");
  const problem = page.getByRole("alert").filter({ hasText: "Your browser has no space left." });
  await expect(problem).toContainText("Open this site in a new tab");
  // Leaving would discard the edit, so it stops and gives the same advice.
  await page.getByRole("button", { name: "Back to library", exact: true }).click();
  const leaving = page.getByTestId("eject-refusal");
  await expect(leaving).toContainText("Open this site in a new tab");
  await leaving.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(leaving).toBeHidden();

  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase("filler");
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  );
  // Chromium notices the free space within half a minute.
  await expect(async () => {
    await problem.getByRole("button", { name: "Retry", exact: true }).click({ timeout: 1_000 });
    await expect(problem).toBeHidden({ timeout: 1_000 });
  }).toPass({ timeout: DEADLINES.save + 30_000 });
  await workspaceSaved(page);
  await page.reload();
  await expect(page.getByTestId("parts-list")).toBeVisible({ timeout: DEADLINES.project });
  await workspaceSaved(page);
  expect(await workspaceDocument(page, "notes")).toContain("Written on a full browser");
});

test("a full browser removes a game, and a tab that still has it open cannot bring it back", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await limitStorage(page);
  await start(page);
  const title = (await page.getByRole("heading", { level: 1 }).textContent())!;
  await open(page, "part-notes");
  await workspaceSaved(page);
  await fillStorage(page);

  const home = await page.context().newPage();
  await home.goto("/");
  const card = savedGameCard(home, title);
  await openLibraryActions(home, card);
  await home.getByRole("menuitem", { name: "Remove game…", exact: true }).click();
  await home.getByTestId("remove-game-confirm").click();
  await expect(card).toHaveCount(0);

  await expect(page.getByText("This project was removed.").first()).toBeVisible();
  await page.close({ runBeforeUnload: false });
  await home.reload();
  await expect(home.getByTestId("saved-game-gallery")).toBeVisible();
  await expect(card).toHaveCount(0);
});

test("a finished new game that a full browser refuses says so and can be downloaded", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await limitStorage(page);
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-ai").click();
  await page.getByTestId("template-custom").click();
  await page.getByRole("textbox", { name: "Your idea" }).fill("Find a blue lantern.");
  await fillStorage(page);
  await page.getByTestId("boot-game").click();

  const problem = page.getByTestId("removed-tab-note");
  await expect(problem).toContainText(
    "Your browser could not save this new game. Download it to keep it.",
    { timeout: DEADLINES.agent },
  );
  await waitForRoom(page, 1, { coldBoot: true });
  // The first refused timeline and checkpoint writes have happened by now.
  await expect.poll(() => agentActivity(page)).toContain("You stand in generated room 1.");
  await page.screenshot({ path: testInfo.outputPath("new-game-not-saved.png") });
  await expect(page.getByText("Create needs a saved game.")).toBeVisible();
  await expect(page.getByText("This project was removed.")).toHaveCount(0);
  await expect(page.getByText("saving is retrying in the background")).toHaveCount(0);
  await expect(problem.getByRole("button")).toHaveText(["Download game", "Exit"]);

  const saved = page.waitForEvent("download");
  await problem.getByRole("button", { name: "Download game", exact: true }).click();
  const game = await readGameZip(new Uint8Array(await readFile(await (await saved).path())));
  expect(Object.keys(game.files)).toContain("LOGDIR");
  // Nothing was removed: the answer names only what this ZIP leaves out.
  expect(game.progress?.autosave).toBeTruthy();
  expect(game.map).toBeUndefined();
  await expect(page.getByTestId("export-refusal")).toHaveText(
    "Downloaded the game. The ZIP has a recovery file for recent play history. Reopening the game will not restore that history. This ZIP leaves out the map of visited rooms and its notes.",
  );
  await expect(problem).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("new-game-downloaded.png") });

  // Exit asks as the arrow does, because leaving loses this game.
  await problem.getByRole("button", { name: "Exit", exact: true }).click();
  const leaving = page.getByTestId("eject-refusal");
  await expect(leaving).toContainText("Browser storage could not save latest progress.");
  // The question is the one message: it says what is at stake and holds each way out.
  await expect(leaving).toContainText("Download this new game to keep it.");
  await expect(leaving).toContainText("Discard and exit removes the game.");
  await expect(leaving).not.toContainText("previously saved progress");
  // Retry can never save a game that has no place in this browser, so it is not offered.
  await expect(leaving.getByRole("button")).toHaveText([
    "Download game",
    "Discard and exit",
    "Cancel",
  ]);
  await expect(leaving.locator(".ui-btn--primary")).toHaveText("Download game");
  await expect(problem).toBeHidden();
  await expect(page.getByText("Create needs a saved game.")).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath("new-game-exit-asks.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(leaving.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("new-game-exit-asks-phone.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await leaving.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(leaving).toBeHidden();
  await expect(problem).toBeVisible();
  await problem.getByRole("button", { name: "Exit", exact: true }).click();
  await leaving.getByRole("button", { name: "Discard and exit", exact: true }).click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
});
