import { expect, test } from "./test.ts";
import {
  enterCreateMode,
  enterPlayMode,
  isolateStorage,
  openGameOptions,
  textHook,
} from "./engineProbe.ts";

/**
 * The Help guide opens from every screen, and each "Show me" opens the real
 * control it describes — or is absent where that control cannot open.
 */
test("the home screen's Help opens the guide and Go to Create opens Create", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("btn-help").click();
  const guide = page.getByTestId("help-guide");
  await expect(guide).toBeVisible();
  await expect(guide.getByRole("heading", { name: "Walking and talking" })).toBeVisible();
  // In-game controls cannot open from the home screen.
  await expect(guide.getByTestId("help-action-controls")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("help-home.png") });

  await guide.getByTestId("help-section-creating").click();
  await guide.getByTestId("help-action-create").click();
  await expect(guide).toBeHidden();
  await expect(page.getByTestId("create-adventure-disclosure")).toHaveAttribute("open", "");
});

test("in a game, the guide's Show me opens the controls and the map", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect
    .poll(async () => (await textHook(page)).frame, { timeout: 30_000 })
    .toBeGreaterThan(0);

  await openGameOptions(page, "help-menu");
  await page.getByTestId("btn-help-guide").click();
  const guide = page.getByTestId("help-guide");
  await guide.getByTestId("help-action-controls").click();
  await expect(page.getByTestId("game-controls")).toBeVisible();
  await page.getByTestId("controls-close").click();

  await openGameOptions(page, "help-menu");
  await page.getByTestId("btn-help-guide").click();
  await guide.getByTestId("help-action-map").first().click();
  await expect(page.getByTestId("world-map")).toBeVisible();
});

// Rule: Help starts with what the screen is for. A link to one topic or list opens that instead.
test("Help opens on Playing in Play and on Creating in Create", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect
    .poll(async () => (await textHook(page)).frame, { timeout: 30_000 })
    .toBeGreaterThan(0);
  const guide = page.getByTestId("help-guide");
  const opensOn = async (section: string, from = "btn-help-guide") => {
    await openGameOptions(page, "help-menu");
    await page.getByTestId(from).click();
    await expect(guide.getByTestId(`help-section-${section}`)).toHaveAttribute(
      "aria-current",
      "true",
    );
    await guide.getByTestId("help-guide-close").click();
    await expect(guide).toBeHidden();
  };

  await opensOn("playing");
  await enterCreateMode(page);
  await opensOn("creating");
  await opensOn("shortcuts", "btn-keyboard-shortcuts");
  await opensOn("creating");
  await enterPlayMode(page);
  await opensOn("playing");
});

test("Help opens on Creating in a new game without a room", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-blank").click();
  await page.getByTestId("local-create-submit").click();
  await expect(page.getByTestId("empty-project-stage")).toBeVisible();
  await openGameOptions(page, "help-menu");
  await page.getByTestId("btn-help-guide").click();
  await expect(page.getByTestId("help-section-creating")).toHaveAttribute("aria-current", "true");
});

test("the guide fits a phone without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("btn-help").click();
  const guide = page.getByTestId("help-guide");
  await expect(guide).toBeVisible();
  const box = (await guide.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: test.info().outputPath("help-phone.png") });
  await guide.getByTestId("help-section-games").click();
  const sharing = guide.locator('[data-topic="share"]');
  await sharing.evaluate((topic) => topic.scrollIntoView({ block: "center" }));
  await expect(sharing).toContainText("The backup report lists any limitations.");
  await page.screenshot({ path: test.info().outputPath("help-backup-phone.png") });
});
