import type { Page } from "@playwright/test";
import { renderPicture } from "../../src/picture/renderer.ts";
import { createPictureSurface } from "../../src/types.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import { isolateStorage, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";

async function picture(page: Page) {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  if (page.viewportSize()!.width <= 600) await page.getByTestId("workspace-parts").click();
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  return studio;
}
async function history(page: Page) {
  return page.evaluate(() => {
    const session = (
      window as unknown as {
        __AGI_PROJECT__: { getSession(): ProjectSession };
      }
    ).__AGI_PROJECT__.getSession();
    return {
      commits: session.capture().history.commits.length,
      source: session.model.capture().read("picture:1")!.content,
    };
  });
}
for (const width of [1063, 390]) {
  test.describe(`${width} palette`, () => {
    test.use({
      viewport: { width, height: width === 1063 ? 815 : 844 },
      hasTouch: width === 390,
    });
    test(`palette follows the tool and selection with one Undo step${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      const studio = await picture(page);
      const strip = studio.locator(".workspace-palette");
      // The colours stay in one place: with nothing selected they are the next shape's.
      await expect(strip.getByRole("radiogroup", { name: "Palette", exact: true })).toBeVisible();
      const place = await strip.boundingBox();
      const next = studio.getByTestId("studio-value-visual");
      await strip.getByRole("radio", { name: "Colour 6: brown", exact: true }).click();
      await expect(next).toHaveAttribute("data-value", "6");
      await studio.locator('button[data-tool="brush"]').click();
      await expect(next).toHaveAttribute("data-value", "6");
      expect(await strip.boundingBox()).toEqual(place);
      const scrubber = studio.getByTestId("studio-scrubber");
      await expect(scrubber).toBeVisible();
      const box = (await strip.boundingBox())!;
      expect((await scrubber.boundingBox())!.y).toBeGreaterThanOrEqual(box.y + box.height);
      await studio.locator('button[data-tool="select"]').click();
      await studio.getByRole("radio", { name: "Items", exact: true }).click();
      const sun = studio.locator('[role="treeitem"][data-row="sun"]');
      await expect(sun).toBeVisible();
      await sun.click();
      await workspaceSaved(page);
      const before = await history(page);
      const red = strip.getByRole("radio", { name: "Colour 4: red", exact: true });
      await expect(red).toBeVisible();
      await red.click();
      await expect(red).toHaveAttribute("aria-checked", "true");
      expect(await history(page)).toEqual(before);
      await workspaceUpdated(page);
      const after = await history(page);
      expect(after.source).not.toEqual(before.source);
      expect(after.commits).toBe(before.commits + 1);
      if (width <= 600) await page.getByRole("button", { name: "Edit", exact: true }).click();
      await red.press("ControlOrMeta+z");
      await workspaceSaved(page);
      expect((await history(page)).source).toEqual(before.source);
      await expect(strip.getByRole("radio").first()).toBeVisible();
      await studio
        .getByTestId("studio-options-bar")
        .getByRole("radio", { name: "Priority", exact: true })
        .click();
      // The sun has no priority yet: the row gives it its first, as one Undo step.
      const flat = await history(page);
      const band = strip.getByRole("radio", { name: /^Priority 8:/ });
      await expect(band).toBeVisible();
      await expect(studio.getByTestId("studio-value-priority")).toHaveAttribute(
        "data-value",
        "off",
      );
      await band.click();
      await expect(band).toHaveAttribute("aria-checked", "true");
      await workspaceUpdated(page);
      if (width <= 600) await page.getByRole("button", { name: "Edit", exact: true }).click();
      await band.press("ControlOrMeta+z");
      await workspaceSaved(page);
      expect((await history(page)).source).toEqual(flat.source);
    });

    test(`a click on the cottage's roof recolours only the roof${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
      page,
    }) => {
      const studio = await picture(page);
      const pane = studio.locator(".studio-pane").last();
      const press = async (x: number, y: number) => {
        const box = (await pane.boundingBox())!;
        const at = [box.x + ((x + 0.5) * box.width) / 160, box.y + ((y + 0.5) * box.height) / 168];
        if (width === 390) await page.touchscreen.tap(at[0]!, at[1]!);
        else await page.mouse.click(at[0]!, at[1]!);
      };
      /** The roof, its edge, the door, a window, the wall and the path beside the house. */
      const colours = async () => {
        const surface = createPictureSurface();
        const bytes = await page.evaluate(() => [...window.__AGI_STUDIO__!.bytes()]);
        renderPicture(Uint8Array.from(bytes), surface);
        const at = (x: number, y: number) => surface.visual[y * 160 + x];
        return [at(28, 57), at(3, 67), at(21, 84), at(11, 79), at(27, 90), at(40, 108)];
      };
      const swatch = studio.getByTestId("studio-value-visual");
      const colour = (n: number) => studio.locator(`.workspace-palette [data-colour="${n}"]`);
      expect(await colours()).toEqual([4, 4, 4, 11, 7, 6]);
      await press(28, 57);
      await expect(swatch).toHaveAttribute("data-value", "4");
      // Blue, then the wall's grey, then green: the roof alone each time.
      for (const next of [1, 7, 2]) {
        await colour(next).click();
        await expect(swatch).toHaveAttribute("data-value", `${next}`);
        await expect.poll(colours).toEqual([next, next, 4, 11, 7, 6]);
        if (next === 1)
          await page.screenshot({
            path: test.info().outputPath(`roof-${width}.png`),
            animations: "disabled",
          });
      }
      // Chosen by its name, the cottage takes a colour whole.
      await studio.getByRole("radio", { name: "Items", exact: true }).click();
      await studio.locator('[role="treeitem"][data-row="cottage"]').click();
      await expect(swatch).toHaveAttribute("data-value", "mixed");
      await colour(1).click();
      await expect.poll(colours).toEqual([1, 1, 1, 1, 1, 1]);
    });
  });
}

test("the colour row is the one place to pick a colour or a priority", async ({ page }) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  const studio = await picture(page);
  const strip = studio.locator(".workspace-palette");
  const options = studio.getByTestId("studio-options-bar");
  await studio.locator('button[data-tool="brush"]').click();
  await options.getByRole("radio", { name: "Priority", exact: true }).click();
  // Priority: the band under the pointer, four control lines, bands 4–15, then Off.
  const bands = strip.getByRole("radiogroup", { name: "Priority", exact: true });
  await expect(bands).toBeVisible();
  await expect(bands.getByRole("radio")).toHaveCount(18);
  // The choices stand in two rows: Left and Right step along, Up and Down cross over.
  const wall = bands.getByRole("radio", { name: /^Wall:/ });
  await wall.click();
  await wall.press("ArrowRight");
  await expect(bands.getByRole("radio", { name: /^Gate:/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const below = bands.locator('[data-colour="11"]');
  await expect(below).toBeFocused();
  await expect(below).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowUp");
  await expect(bands.getByRole("radio", { name: /^Gate:/ })).toBeFocused();
  await page.screenshot({
    path: test.info().outputPath("priority-1063.png"),
    animations: "disabled",
  });
  await bands.getByRole("radio", { name: /^Priority 8:/ }).click();
  const well = studio.getByTestId("studio-value-priority");
  await expect(well).toBeVisible();
  await expect(well).toHaveAttribute("data-value", "8");
  await bands.getByRole("radio", { name: /^By height/ }).click();
  await expect(well).toHaveAttribute("data-value", "band");
  await expect(well).toHaveAccessibleName(/^Priority for new shapes: \d+ by height$/);
  // The swatches choose what the row offers. The lens keeps the other plane locked.
  const artWell = studio.getByTestId("studio-value-visual");
  await artWell.click();
  await expect(bands).toHaveCount(0);
  await expect(studio.getByTestId("studio-current-values")).toContainText("Visual is locked.");
  await expect(
    studio.getByTestId("studio-current-values").getByRole("button", { name: "Unlock" }),
  ).toBeVisible();
  await well.click();
  await bands.getByRole("radio", { name: /^Water:/ }).click();
  await expect(well).toHaveAttribute("data-value", "3");
  await expect(well).toContainText("Water");
  await options.getByRole("radio", { name: "Visual", exact: true }).click();
  await studio.locator('button[data-tool="select"]').click();
  await studio.getByRole("radio", { name: "Items", exact: true }).click();
  const sun = studio.locator('[role="treeitem"][data-row="sun"]');
  await expect(sun).toBeVisible();
  await sun.click();
  const red = strip.getByRole("radio", { name: "Colour 4: red", exact: true });
  // Off takes the shape's colour away, and the next colour brings it back.
  await strip.getByRole("radio", { name: /^Off:/ }).click();
  await expect(artWell).toHaveAttribute("data-value", "off");
  await red.click();
  await workspaceUpdated(page);
  await expect(artWell).toHaveAttribute("data-value", "4");
  const beforeKey = await history(page);
  await expect(red).toBeVisible();
  await red.press("ArrowRight");
  await expect(strip.getByRole("radio", { name: /^Colour 5:/ })).toBeFocused();
  expect(await history(page)).toEqual(beforeKey);
  await workspaceUpdated(page);
  expect((await history(page)).commits).toBe(beforeKey.commits + 1);
  await page.keyboard.press("ControlOrMeta+z");
  await workspaceSaved(page);
  expect((await history(page)).source).toEqual(beforeKey.source);
  await options.getByRole("radio", { name: "Priority", exact: true }).click();
  // A shape without a priority takes its first one here, and Off takes it away again.
  await expect(well).toHaveAttribute("data-value", "off");
  await bands.getByRole("radio", { name: /^Priority 8:/ }).click();
  await expect(well).toHaveAttribute("data-value", "8");
  await bands.getByRole("radio", { name: /^Off:/ }).click();
  await expect(well).toHaveAttribute("data-value", "off");
});
