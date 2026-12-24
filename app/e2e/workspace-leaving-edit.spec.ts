import type { Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import { workspaceSaved } from "./engineProbe.ts";
import { open, start } from "./pictureWorkspaceShared.ts";
import { openStoredWorkspace, workspaceDocument } from "./workspaceShared.ts";

// Leaving a game waits for its progress and its timeline, and Create stays open meanwhile. With
// localStorage full there is no recovery copy, so only the save before closing can keep an edit.

type Leaving = { sealTimeline?: () => void; fullStorage?: boolean };

/** Hold the last wait of leaving, and let localStorage run full on request. */
async function holdLeaving(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const probe = window as unknown as Leaving;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, never]) {
      if ((args[0] as { type?: string }).type === "historyEnd" && !probe.sealTimeline)
        probe.sealTimeline = () => post.apply(this, args);
      else post.apply(this, args);
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (probe.fullStorage) throw new DOMException("Full storage", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
}

for (const part of ["world", "notes"] as const)
  test(`${part === "world" ? "a Launch name" : "a note"} changed while the game closes is there when it opens again`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await holdLeaving(page);
    await start(page);
    const title = (await page.getByRole("heading", { level: 1 }).textContent())!;
    if (part === "world") {
      await open(page, "part-room:1:logic");
      await page.getByTestId("workspace-update-menu").click();
      await page.getByRole("menuitem", { name: "New launch…" }).click();
    } else await page.getByTestId("part-notes").click();
    const field =
      part === "world"
        ? page.getByTestId("launch-name-input")
        : page.getByLabel("Game notes", { exact: true });
    await expect(field).toBeVisible();
    await workspaceSaved(page);

    await page.getByRole("button", { name: "Back to library", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Leaving).sealTimeline !== undefined))
      .toBe(true);
    await page.evaluate(() => {
      (window as unknown as Leaving).fullStorage = true;
    });
    await field.fill("Changed at the door");
    await field.press("Tab");
    await page.evaluate(() => (window as unknown as Leaving).sealTimeline!());
    await expect(page.getByTestId("saved-game-gallery")).toBeVisible();

    await page.reload();
    await openStoredWorkspace(page, title);
    expect(await workspaceDocument(page, part)).toContain("Changed at the door");
  });

test("a note changed while Reload saves is there on the new page", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await holdLeaving(page);
  await start(page);
  const title = (await page.getByRole("heading", { level: 1 }).textContent())!;
  await page.getByTestId("part-notes").click();
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toBeVisible();
  await workspaceSaved(page);
  // A part of the app that fails to load raises the notice.
  await page.evaluate(() => window.dispatchEvent(new Event("vite:preloadError")));
  await page
    .getByTestId("stale-version-notice")
    .getByRole("button", { name: "Reload", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Leaving).sealTimeline !== undefined))
    .toBe(true);
  await page.evaluate(() => {
    (window as unknown as Leaving).fullStorage = true;
  });
  await notes.fill("Changed at the door");
  await notes.press("Tab");
  const reloaded = page.waitForEvent("load");
  await page.evaluate(() => (window as unknown as Leaving).sealTimeline!());
  await reloaded;
  // The new page opens the game again.
  await expect(page.getByRole("heading", { name: title, exact: true, level: 1 })).toBeVisible();
  await workspaceSaved(page);
  expect(await workspaceDocument(page, "notes")).toContain("Changed at the door");
});
