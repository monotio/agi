import { expect, reviewShot, test } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  gameHint,
  isolateStorage,
  agentActivity,
  openDeveloperActivity,
  probe,
  progressStorageKey,
  screenText,
  textHook,
  waitForCycles,
} from "./engineProbe.ts";

/**
 * Proof of the base template's Sierra chrome in the real browser: the menu
 * bar, the save/restore selectors and the shared death box all live on the
 * engine's text surface, driven by the fixed logic 0 / logic 255 the harness
 * installs at genesis. No fixture needed — the stub agent authors the game.
 */

test.beforeEach(async ({ page }) => {
  await isolateStorage(page);
});

async function bootAgentGame(page: Page): Promise<void> {
  await page.goto("/");
  await openDeveloperActivity(page);
  await page.getByTestId("boot-agent").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => agentActivity(page), { timeout: 30_000 }).toContain("assembled room 1");
  await expect.poll(async () => (await probe(page)).frame, { timeout: 20_000 }).toBeGreaterThan(0);
  await expect
    .poll(async () => (await textHook(page)).cycle, { timeout: 20_000 })
    .toBeGreaterThan(0);
  // Room 1's entry description is a print window; acknowledge it.
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal, { timeout: 5_000 }).toBe(null);
}

async function expectModal(page: Page, kind: string | null, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await textHook(page)).modal, { timeout }).toBe(kind);
}

async function typeCommand(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.fill(text);
  await input.press("Enter");
}

test("the template menu bar drives save and restore on the text surface", async ({ page }) => {
  await bootAgentGame(page);
  const locator = await progressStorageKey(page, "custom");

  // ESC is bound to the menu controller: the bar and the open File column
  // render as engine text, not DOM.
  await page.keyboard.press("Escape");
  await expectModal(page, "menu");
  const bar = await screenText(page);
  for (const word of ["File", "Action", "Speed", "Sound", "Help"]) expect(bar).toContain(word);
  for (const item of ["Save Game", "Restore Game", "Restart Game", "Quit"])
    expect(bar).toContain(item);

  // Save Game is the File column's first item: ENTER fires its controller.
  await page.keyboard.press("Enter");
  await expectModal(page, "save");

  // Pick the first slot, name it, confirm the engine's "Save in slot?" line.
  await page.keyboard.press("Enter");
  await expect(await gameHint(page, "prompt-hint")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.getByTestId("input-line").fill("Checkpoint");
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page)).toContain("Save in slot 1?");
  await expect.poll(() => screenText(page)).toContain("Checkpoint");
  await page.keyboard.press("Enter");
  await expectModal(page, null);
  await expect
    .poll(
      () =>
        page.evaluate(
          (key) =>
            Object.keys(
              JSON.parse(
                localStorage.getItem(`monotio_agi.saves.${encodeURIComponent(key)}`) ??
                  '{"slots":{}}',
              ).slots,
            ).length,
          locator,
        ),
      { timeout: 15_000 },
    )
    .toBe(1);

  // Restore through the same menu: File column, second item.
  await page.keyboard.press("Escape");
  await expectModal(page, "menu");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expectModal(page, "restore");
  await expect.poll(() => screenText(page)).toContain("Checkpoint");
  await page.keyboard.press("Enter");
  await expectModal(page, null);
  await expect.poll(() => agentActivity(page)).toContain("Restoring saved game from local storage");
  // The world is alive after the restore: cycles advance again.
  await waitForCycles(page, 2);
});

test("the native death window keeps the menu, parser and recovery shortcuts available", async ({
  page,
}) => {
  await bootAgentGame(page);

  await typeCommand(page, "die");
  await expect.poll(() => screenText(page), { timeout: 10_000 }).toContain("You have died.");
  await expect.poll(() => screenText(page)).toContain("Press F7 to restore");
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await expectModal(page, null);
  await reviewShot(page, "template-death-window");

  await page.keyboard.press("Escape");
  await expectModal(page, "menu");
  await expect.poll(() => screenText(page)).toContain("Restore Game");
  await page.keyboard.press("Escape");
  await expectModal(page, null);

  await typeCommand(page, "look");
  await expect.poll(() => screenText(page)).toContain("You are dead.");

  await typeCommand(page, "quit");
  await expect.poll(() => screenText(page)).toContain("Press ENTER to quit.");
  expect(await screenText(page)).toContain("Press ESC to keep playing.");
  await page.keyboard.press("Escape");
  await expect.poll(() => screenText(page)).toContain("You have died.");

  await page.keyboard.press("F7");
  await expectModal(page, "restore");
  await page.keyboard.press("Escape");
  await expectModal(page, null);
  await expect.poll(() => screenText(page)).toContain("You have died.");

  await page.keyboard.press("F9");
  await expectModal(page, "print");
  await expect.poll(() => screenText(page)).toContain("generated room 1");
  await page.keyboard.press("Enter");
  await expectModal(page, null);
  await waitForCycles(page, 2);
});
