import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import { start, open } from "./pictureWorkspaceShared.ts";

/**
 * Drawing needs a picture that holds still: picking a tool, a colour, a lens or an item never moves
 * or resizes it, at a laptop's size, in Focus and on a phone.
 */
async function picture(page: Page, focus: boolean): Promise<Locator> {
  await start(page);
  await open(page, "part-room:1:picture:1");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio.locator(".studio-pane__pixels")).toBeVisible();
  if (focus && (await page.getByTestId("workspace-focus").getAttribute("aria-pressed")) !== "true")
    await page.getByTestId("workspace-focus").click();
  return studio;
}

/** The picture's box once two frames agree, so a layout still settling is not read. */
async function box(studio: Locator) {
  const pixels = studio.locator(".studio-pane__pixels").first();
  let last = await pixels.boundingBox();
  await expect(async () => {
    const previous = last;
    await studio.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    last = await pixels.boundingBox();
    expect(last).toEqual(previous);
  }).toPass();
  return last!;
}

for (const [width, height, focus] of [
  [1280, 720, true],
  [1280, 720, false],
  [390, 844, false],
] as const)
  test.describe(`${width}×${height}${focus ? " in Focus" : ""}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });
    test(`the picture holds still while tools, colours and items change${width === 390 ? " @phone" : focus ? " @webkit-desktop" : ""}`, async ({
      page,
    }) => {
      const studio = await picture(page, focus);
      const lens = (name: string) =>
        page
          .getByRole("radiogroup", { name: "Lens", exact: true })
          .getByRole("radio", { name, exact: true });
      const tool = (id: string) => studio.locator(`button[data-tool="${id}"]`);
      const still = await box(studio);
      // The bar stands above the picture, never over it.
      const view = (await page
        .getByRole("radiogroup", { name: "Lens", exact: true })
        .boundingBox())!;
      expect(view.y + view.height).toBeLessThanOrEqual(still.y);
      const moved: string[] = [];
      const look = async (step: string) => {
        const now = await box(studio);
        if (JSON.stringify(now) !== JSON.stringify(still))
          moved.push(`${step}: ${JSON.stringify(now)}, was ${JSON.stringify(still)}`);
      };
      for (const id of ["line", "rect", "polygon", "fill", "brush", "pipette", "hand", "point"]) {
        await tool(id).click();
        await look(id);
      }
      await tool("select").click();
      await studio.getByRole("radio", { name: "Items", exact: true }).click();
      await studio.locator('[role="treeitem"][data-row="sun"]').click();
      await look("select with an item");
      await tool("point").click();
      await look("points with an item");
      await lens("Priority").click();
      await look("points with an item, Priority lens");
      await tool("select").click();
      await look("select with an item, Priority lens");
      await tool("brush").click();
      await look("brush, Priority lens");
      expect(moved).toEqual([]);
    });
  });
