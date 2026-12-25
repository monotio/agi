import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import {
  enterCreateMode,
  isolateStorage,
  storedAutosave,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  waitForGameInput,
} from "./engineProbe.ts";

test("Play explains refused progress entry storage and clears the notice when progress saves @phone", async ({
  page,
}) => {
  const files = createStarterProject("starter").files();
  await page.route("**/fixtures/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/fixtures/") return route.fulfill({ json: ["checkpoint-proof"] });
    if (path === "/fixtures/checkpoint-proof/") return route.fulfill({ json: [...files.keys()] });
    const bytes = files.get(path.split("/").at(-1)!);
    return route.fulfill(bytes ? { body: Buffer.from(bytes) } : { status: 404 });
  });
  await isolateStorage(page);
  await page.goto("/");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    const fault = window as unknown as { checkpointWritesRefused: boolean };
    fault.checkpointWritesRefused = true;
    Storage.prototype.setItem = function (key, value) {
      if (fault.checkpointWritesRefused && key.startsWith("monotio_agi.autosave."))
        throw new DOMException("Injected full storage", "QuotaExceededError");
      write.call(this, key, value);
    };
    (window as unknown as { restoreCheckpointStorage: () => void }).restoreCheckpointStorage =
      () => {
        fault.checkpointWritesRefused = false;
      };
  });
  await page.getByTestId("boot-checkpoint-proof").click();
  await waitForGameInput(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const notice = page.getByTestId("checkpoint-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText(
    "Browser storage refused your progress. Free some space, then keep playing to try again.",
  );
  expect((await textHook(page)).autosave).toBe(-1);
  for (const [width, height] of [
    [1063, 815],
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(notice).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath(`checkpoint-notice-${width}.png`) });
  }
  await page.evaluate(() =>
    (window as unknown as { restoreCheckpointStorage: () => void }).restoreCheckpointStorage(),
  );
  // The pagehide handler asks the live worker for a fresh checkpoint.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await waitForAutosaveAfter(page, -1);
  await expect(notice).toBeHidden();
  await waitForCycles(page, 2);
  await page.evaluate(() => {
    (window as unknown as { checkpointWritesRefused: boolean }).checkpointWritesRefused = true;
    window.dispatchEvent(new Event("pagehide"));
  });
  await expect(notice).toBeVisible();
  await enterCreateMode(page);
  await expect(notice).toBeHidden();
  expect(await page.evaluate(() => window.__AGI_STATE__?.checkpointProblem)).toBe("");
});

const TUTORIAL = "catalog-adventure-department-1.2.0";

/** Play the tutorial, type a command, and open Create while that progress is still being saved. */
async function openCreateDuringSave(
  page: Page,
): Promise<{ before: number; save(): Promise<void> }> {
  await page.addInitScript(() => {
    const fault = window as unknown as {
      holdSaves: boolean;
      heldSaves: (() => void)[];
      refuseSaves: boolean;
    };
    Object.assign(fault, { holdSaves: false, heldSaves: [], refuseSaves: false });
    const request = navigator.locks.request.bind(navigator.locks) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    navigator.locks.request = async (name: string, ...rest: unknown[]) => {
      if (fault.holdSaves && name.startsWith("monotio_agi.checkpoint."))
        await new Promise<void>((resolve) => fault.heldSaves.push(resolve));
      return request(name, ...rest);
    };
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (fault.refuseSaves && key.startsWith("monotio_agi.autosave."))
        throw new DOMException("Injected full storage", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForGameInput(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const before = await waitForAutosaveAfter(page, -1);
  const input = page.getByTestId("input-line");
  await input.fill("look");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await waitForCycles(page, 2);
  await page.evaluate(() => {
    (window as unknown as { holdSaves: boolean }).holdSaves = true;
  });
  await enterCreateMode(page);
  await expect(page.getByTestId("part-state")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { heldSaves: unknown[] }).heldSaves.length),
    )
    .toBeGreaterThan(0);
  return {
    before,
    save: () =>
      page.evaluate(() => {
        const held = window as unknown as { holdSaves: boolean; heldSaves: (() => void)[] };
        held.holdSaves = false;
        for (const release of held.heldSaves.splice(0)) release();
      }),
  };
}

test("leaving the tutorial from Create keeps the newest progress and reports no failure", async ({
  page,
}) => {
  await isolateStorage(page);
  const { before, save } = await openCreateDuringSave(page);
  await save();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect(page.getByTestId("eject-refusal")).toBeHidden();
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBeGreaterThan(before);
});

test("leaving Create still says when the browser refused the latest progress", async ({ page }) => {
  await isolateStorage(page);
  const { before, save } = await openCreateDuringSave(page);
  await page.evaluate(() => {
    (window as unknown as { refuseSaves: boolean }).refuseSaves = true;
  });
  await save();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("eject-refusal")).toContainText(
    "Browser storage could not save latest progress.",
  );
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBe(before);
});

test("leaving Create reports no failure when a second tab holds the newer progress", async ({
  page,
  context,
}) => {
  await isolateStorage(page);
  const { save } = await openCreateDuringSave(page);
  const second = await context.newPage();
  await second.goto("/");
  await second.getByTestId("catalog-play-adventure-department").click();
  await waitForGameInput(second);
  await second.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await waitForAutosaveAfter(second, -1);
  const newer = await storedAutosave(second, TUTORIAL);
  await save();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect(page.getByTestId("eject-refusal")).toBeHidden();
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBeGreaterThanOrEqual(newer!.cycle);
});

type Write = "place" | "timeline";

/** Refuse these writes from now on. With an empty list the browser has space again. */
async function refuseWrites(page: Page, writes: readonly Write[]): Promise<void> {
  await page.evaluate((writes) => {
    const fault = window as unknown as { refusedWrites?: readonly Write[] };
    const patched = fault.refusedWrites !== undefined;
    fault.refusedWrites = writes;
    if (patched) return;
    const refuse = (write: Write) => {
      if (fault.refusedWrites!.includes(write))
        throw new DOMException("Injected full storage", "QuotaExceededError");
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      refuse("place");
      setItem.call(this, key, value);
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const { projectId } = args[0] as { projectId?: string };
      refuse(projectId?.startsWith("history/") ? "timeline" : "place");
      return put.apply(this, args);
    };
  }, writes);
}

/** Play the tutorial past a saved place, then fill the browser and choose Exit. */
async function exitFullBrowser(page: Page): Promise<number> {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForGameInput(page);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const saved = await waitForAutosaveAfter(page, -1);
  await refuseWrites(page, ["place", "timeline"]);
  await waitForCycles(page, 2);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByTestId("checkpoint-notice")).toBeVisible();
  await expect(page.getByTestId("history-unsaved")).toBeVisible();
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("eject-refusal")).toBeVisible();
  return saved;
}

/** Every message on the page about the running game: above its picture and over it. */
function gameNotices(page: Page): Locator {
  return page.locator(".shell-notices > :not(dialog), .screen-notes > *").filter({ visible: true });
}

// Rule: when Exit asks about work the browser cannot save, its question is the only message, and
// it holds every way out. The messages it stands in for come back with Cancel.
test("Exit on a full browser asks in one message, and each choice does what it says", async ({
  page,
}) => {
  const saved = await exitFullBrowser(page);
  const question = page.getByTestId("eject-refusal");
  await expect(question).toContainText("Browser storage could not save latest progress.");
  await expect(question.getByRole("button")).toHaveText([
    "Retry",
    "Download game",
    "Discard and exit",
    "Cancel",
  ]);
  for (const [width, height] of [
    [390, 844],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(gameNotices(page)).toHaveCount(1);
    await expect(question.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`exit-asks-${width}.png`) });
  }

  const download = page.waitForEvent("download");
  await question.getByRole("button", { name: "Download game", exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/\.zip$/);
  await expect(question).toBeVisible();

  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toBeHidden();
  await expect(page.getByTestId("checkpoint-notice")).toBeVisible();
  await expect(page.getByTestId("history-unsaved")).toBeVisible();
  await waitForCycles(page, 2);

  await page.getByTestId("btn-exit").click();
  await question.getByRole("button", { name: "Discard and exit", exact: true }).click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBe(saved);
});

test("Retry asks only about the timeline when the place is saved, and leaves when both are", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const saved = await exitFullBrowser(page);
  const question = page.getByTestId("eject-refusal");
  await question.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(question.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  await expect(gameNotices(page)).toHaveCount(1);

  await refuseWrites(page, ["timeline"]);
  await question.getByRole("button", { name: "Retry", exact: true }).click();
  const timeline = page.getByTestId("eject-history");
  await expect(timeline).toContainText("This session's rewind timeline is not saved yet.", {
    timeout: 20_000,
  });
  await expect(question).toBeHidden();
  await expect(page.getByTestId("checkpoint-notice")).toBeHidden();
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBeGreaterThan(saved);
  await page.screenshot({ path: test.info().outputPath("exit-asks-timeline.png") });
  await timeline.getByRole("button", { name: "Cancel", exact: true }).click();

  await refuseWrites(page, ["place", "timeline"]);
  await waitForCycles(page, 2);
  await page.getByTestId("btn-exit").click();
  await expect(question).toBeVisible();
  const refused = (await storedAutosave(page, TUTORIAL))!.cycle;
  await refuseWrites(page, []);
  await question.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("catalog-play-adventure-department")).toHaveText("Resume");
  expect((await storedAutosave(page, TUTORIAL))!.cycle).toBeGreaterThan(refused);
});
