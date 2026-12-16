import { expect, test } from "./test.ts";

/**
 * Protects 13-inch laptop ergonomics (1280×720 usable browser viewport):
 * primary shelves, rooms, canvases and controls stay usable without stacked chrome
 * squeezing them off-screen.
 */
test.describe("13-inch laptop viewport budget", () => {
  test.use({ viewport: { width: 1280, height: 720 }, reducedMotion: "reduce" });

  test("Home, Play + Agent, and Create editors protect usable space at 1280×720 @webkit-desktop", async ({
    page,
  }) => {
    await page.goto("/");

    // Home: first row of the game shelf (including Play button) sits above the 720px fold.
    const firstCardPlay = page
      .getByRole("region", { name: "Your games" })
      .getByRole("article")
      .first()
      .getByRole("button", { name: "Play", exact: true });
    await expect(firstCardPlay).toBeVisible();
    const cardPlayBox = (await firstCardPlay.boundingBox())!;
    expect(
      cardPlayBox.y + cardPlayBox.height,
      "first shelf Play button fits above 720px",
    ).toBeLessThanOrEqual(720);

    // Boot tutorial into Play and open Agent: play strip stays on a single row.
    await page.getByRole("button", { name: /^Play/ }).first().click();
    await expect(page.locator(".screen")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Agent" }).click();
    const playStrip = page.locator(".play-strip");
    await expect(playStrip).toBeVisible();
    expect(
      (await playStrip.boundingBox())!.height,
      "play strip stays one row with Agent open",
    ).toBeLessThanOrEqual(64);
    await page
      .getByRole("complementary", { name: "Agent" })
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();

    // Switch to Create: ROOMS sits at the top of the sidebar; GAME STATE starts collapsed.
    await page.getByRole("radio", { name: "Create" }).click();
    const nav = page.locator('nav[aria-label="Parts list"]');
    await expect(nav).toBeVisible({ timeout: 20_000 });
    const roomsHeading = nav.getByRole("button", { name: /^ROOMS/ });
    await expect(roomsHeading).toBeVisible();
    expect(
      (await roomsHeading.boundingBox())!.y,
      "ROOMS sits near the top of the sidebar",
    ).toBeLessThan(200);
    await expect(nav.getByTestId("parts-toggle-game-state")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(nav.getByRole("button", { name: /Find part/ })).toBeVisible();

    // PICTURE 1: defaults to Side-by-side with ample canvas height and unclipped zoom controls.
    await nav
      .getByRole("button", { name: /^PICTURE 1\b/ })
      .first()
      .click();
    const picStage = page.locator(".studio__stage");
    await expect(picStage).toBeVisible({ timeout: 20_000 });
    expect(
      (await picStage.boundingBox())!.height,
      "PICTURE stage keeps generous height",
    ).toBeGreaterThanOrEqual(360);
    const zoomReset = page
      .locator(".workspace-status")
      .getByRole("button", { name: /Fit|Zoom/ })
      .last();
    const statusBox = (await page.locator(".workspace-status").boundingBox())!;
    const zoomBox = (await zoomReset.boundingBox())!;
    expect(
      zoomBox.x + zoomBox.width,
      "zoom controls stay unclipped inside status bar",
    ).toBeLessThanOrEqual(statusBox.x + statusBox.width);
    await expect(page.getByTestId("context-more-actions")).toHaveCount(0);

    // VIEW 0: generous canvas height, All cels visible, and + Loop button present.
    await nav
      .getByRole("button", { name: /^VIEW 0\b/ })
      .first()
      .click();
    const viewStage = page.locator(".view-studio__stage");
    await expect(viewStage).toBeVisible({ timeout: 20_000 });
    expect(
      (await viewStage.boundingBox())!.height,
      "VIEW stage keeps generous height",
    ).toBeGreaterThanOrEqual(300);
    await expect(page.getByRole("button", { name: "All cels" })).toBeVisible();
    await expect(page.getByRole("button", { name: "+ Loop" })).toBeVisible();

    // LOGIC 0 (shared logic): no empty .workspace-context bar renders.
    await nav
      .getByRole("button", { name: /^LOGIC 0\b/ })
      .first()
      .click();
    await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".workspace-context")).toHaveCount(0);
  });
});
