import { test, expect } from "./test.ts";
import { isolateStorage } from "./engineProbe.ts";

test("Help opens the guides in a new tab and says where games are kept @phone", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("btn-help").click();
  await page.getByTestId("help-section-creating").click();
  for (const name of [
    "Build your first game",
    "LOGIC cookbook",
    "Create guide",
    "LOGIC reference",
  ]) {
    const link = page.getByTestId("help-guide").getByRole("link", { name, exact: true });
    await expect(link).toBeInViewport();
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("href", /\/monotio\/agi\/blob\/main\/docs\//);
  }
  await page.screenshot({ path: test.info().outputPath("help-guides.png") });
  await page.getByTestId("help-section-games").click();
  await expect(page.getByTestId("help-topics-games")).toContainText(
    "A Project file is your backup",
  );
  await page.screenshot({ path: test.info().outputPath("help-games.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("help-section-creating").click();
  await expect(page.getByRole("link", { name: "LOGIC reference", exact: true })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("help-guides-390.png") });
  await page.getByTestId("help-section-games").click();
  await page.locator('[data-topic="keep"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath("help-games-390.png") });
});
