import { expect, test } from "./test.ts";

test("What's new visual release guide opens from Home pill and #whats-new deep link @webkit-desktop @phone", async ({
  page,
}, testInfo) => {
  const isPhone = testInfo.project.name.includes("phone");
  await page.setViewportSize(isPhone ? { width: 390, height: 844 } : { width: 1280, height: 800 });

  await page.goto("/");
  const trigger = page.getByTestId("whats-new-trigger");
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("New in 1.3.6");
  await page.screenshot({ path: testInfo.outputPath("home-with-whats-new-pill.png") });

  await trigger.click();
  const dialog = page.getByTestId("whats-new-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "What's new", exact: true })).toBeVisible();

  // The newest release comes first, as a few short points with its own release notes.
  await expect(dialog.getByTestId(/^whats-new-item-/)).toHaveCount(4);
  await expect(dialog.getByTestId("whats-new-item-change-while-it-runs")).toBeVisible();
  await expect(dialog.getByTestId("whats-new-github-link")).toHaveAttribute(
    "href",
    "https://github.com/monotio/agi/releases/tag/v1.3.6",
  );
  await page.screenshot({ path: testInfo.outputPath("whats-new-1.3.6.png") });
  await dialog.getByTestId("whats-new-version-1.3").click();
  await expect(dialog.getByTestId("whats-new-spotlight")).toContainText(
    "Built for Gemini 4 and Nano Banana 3",
  );
  await expect(dialog.getByTestId("whats-new-spotlight-link")).toHaveAttribute(
    "href",
    "https://ai.google.dev/gemini-api/docs/models",
  );

  // Every visual highlight card renders and its screenshot loads cleanly.
  const expectedItems = [
    "genesis-showreel",
    "ai-settings",
    "save-files",
    "play-controls",
    "phone-touch-keys",
    "download-exits",
  ];
  for (const id of expectedItems) {
    const card = dialog.getByTestId(`whats-new-item-${id}`);
    await expect(card).toBeVisible();
    const img = card.locator("img");
    await img.scrollIntoViewIfNeeded();
    await expect
      .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBe(true);
  }

  // Contributor shoutout and GitHub release notes link are visible.
  await expect(dialog.getByTestId("whats-new-thanks")).toContainText("@zephyern");
  await expect(dialog.getByTestId("whats-new-github-link")).toHaveAttribute(
    "href",
    "https://github.com/monotio/agi/releases/tag/v1.3.0",
  );

  // Capture the visual guide scrolled back to top for visual review.
  await dialog.getByTestId("whats-new-spotlight").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("whats-new-dialog.png") });

  // Jump action closes the guide and opens AI settings.
  await dialog.getByTestId("whats-new-action-ai-settings").click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("ai-settings-dialog")).toBeVisible();
  await page.getByTestId("ai-settings-cancel").click();
  await expect(page.getByTestId("ai-settings-dialog")).toBeHidden();

  // Deep link #whats-new opens the guide directly on load, and Esc closes it and clears the hash.
  await page.goto("/#whats-new");
  await expect(page.getByTestId("whats-new-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("whats-new-dialog")).toBeHidden();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("");
});
