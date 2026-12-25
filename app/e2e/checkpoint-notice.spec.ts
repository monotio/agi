import type { Page } from "@playwright/test";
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
