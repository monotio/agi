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

/**
 * The picture's place on the screen once two frames agree, so a layout still settling is not read.
 * On a phone the editor scrolls to its Items list, and the picture stays in sight above it.
 */
async function box(studio: Locator) {
  const read = () =>
    studio.evaluate((editor) => {
      const { x, y, width, height } = editor
        .querySelector(".studio-pane__pixels")!
        .getBoundingClientRect();
      return { x, y, width, height };
    });
  let last = await read();
  await expect(async () => {
    const previous = last;
    await studio.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    last = await read();
    expect(last).toEqual(previous);
  }).toPass();
  return last;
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
      // The bar stands above the picture, on a phone under it, and never over it.
      const view = (await page
        .getByRole("radiogroup", { name: "Lens", exact: true })
        .boundingBox())!;
      if (width === 390) expect(view.y).toBeGreaterThanOrEqual(still.y + still.height);
      else expect(view.y + view.height).toBeLessThanOrEqual(still.y);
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

for (const [width, height, focus] of [
  [1280, 720, true],
  [1280, 720, false],
  [1063, 815, false],
] as const)
  test(`a message leaves the picture and the colours in place at ${width}×${height}${focus ? ", in Focus @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const studio = await picture(page, focus);
    const notice = page.getByTestId("studio-notice");
    const colour = (name: string) =>
      studio.getByTestId("studio-current-values").getByRole("radio", { name });
    const cell = async (x: number, y: number) => {
      const { width, height } = await box(studio);
      const position = { x: ((x + 0.5) * width) / 160, y: ((y + 0.5) * height) / 168 };
      await studio.locator(".studio-pane__pixels").last().click({ position });
    };
    const still = await box(studio);
    await studio.locator('button[data-tool="line"]').click();
    await cell(40, 110);
    await cell(60, 120);
    await page.keyboard.press("Enter");
    // The line stays selected, and the next colour is not for it.
    await colour("Colour 14: yellow").click();
    await expect(notice).toHaveText(
      "Your next line is yellow. Press Select to change the one you drew.",
    );
    expect(await box(studio)).toEqual(still);
    await colour("Colour 0: black").click();
    await expect(notice).toHaveText(
      "Your next line is black. Press Select to change the one you drew.",
    );
    // Beside the game this one takes two lines, and grows over the row above it.
    await colour("Colour 13: light magenta").click();
    await expect(notice).toContainText("Your next line is light magenta.");
    expect(await box(studio)).toEqual(still);
    await page.screenshot({ path: test.info().outputPath("message.png") });
    // Walk needs two clicks on the picture; its message comes between them.
    await page
      .getByRole("radiogroup", { name: "Lens", exact: true })
      .getByRole("radio", { name: "Priority", exact: true })
      .click();
    await studio.locator('button[data-tool="walk"]').click();
    await cell(40, 150);
    await expect(notice).toContainText("Now click the goal.");
    expect(await box(studio)).toEqual(still);
    await page.getByTestId("studio-notice-close").click();
    await expect(notice).toHaveCount(0);
    expect(await box(studio)).toEqual(still);
  });

for (const [width, height] of [
  [393, 659],
  [320, 640],
  [844, 390],
] as const)
  test.describe(`a phone of ${width}×${height}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
    test("a message stands in the status line, over no button, and moves nothing @phone", async ({
      page,
    }) => {
      const studio = await picture(page, false);
      await page.setViewportSize({ width, height });
      const notice = page.getByTestId("studio-notice");
      const tool = (id: string) => studio.locator(`button[data-tool="${id}"]`).tap();
      const colour = (name: string) =>
        studio.getByTestId("studio-current-values").getByRole("radio", { name }).tap();
      /** Where every control of the editor stands, but the message's own. */
      const controls = () =>
        page.getByTestId("workspace-editor").evaluate((editor) =>
          [...editor.querySelectorAll("button, [role=radio]")]
            .filter((control) => control.checkVisibility() && !control.closest(".status-notice"))
            .map((control) => {
              const { x, y } = control.getBoundingClientRect();
              const name = control.getAttribute("aria-label") ?? control.textContent;
              return `${name.split(":")[0]} ${x},${y}`;
            }),
        );
      await tool("line");
      const still = await box(studio);
      const at = (x: number, y: number) =>
        page.touchscreen.tap(
          Math.round(still.x + ((x + 0.5) * still.width) / 160),
          Math.round(still.y + ((y + 0.5) * still.height) / 168),
        );
      await at(40, 110);
      await at(60, 120);
      await page.getByTestId("studio-path").getByRole("button", { name: "Done" }).tap();
      // The second row of colours comes wholly into sight for the first one picked there.
      await colour("Colour 14: yellow");
      await page.getByTestId("studio-notice-close").tap();
      await expect(notice).toHaveCount(0);
      const before = await controls();
      await colour("Colour 13: light magenta");
      await expect(notice).toHaveText(
        "Your next line is light magenta. Press Select to change the one you drew.",
      );
      expect(await controls()).toEqual(before);
      const line = (await page.getByTestId("workspace-status").boundingBox())!;
      const message = (await page.locator(".status-notice").boundingBox())!;
      const zoom = (await page
        .getByTestId("workspace-status")
        .getByRole("button", { name: "Zoom out", exact: true })
        .boundingBox())!;
      expect(message.y).toBeGreaterThanOrEqual(line.y);
      expect(message.y + message.height).toBeLessThanOrEqual(line.y + line.height);
      expect(message.x + message.width).toBeLessThanOrEqual(zoom.x);
      await page.screenshot({ path: test.info().outputPath("phone-message.png") });
      // Two lines hold it from 390 up. On a smaller screen a tap shows the rest.
      const cut = () => notice.evaluate((text) => text.scrollHeight > text.clientHeight + 2);
      expect(await cut()).toBe(width === 320);
      await notice.tap();
      expect(await cut()).toBe(false);
      await expect(notice).toBeInViewport({ ratio: 1 });
      expect((await page.locator(".status-notice").boundingBox())!.height).toBeLessThanOrEqual(40);
      await page.getByTestId("studio-notice-close").tap();
      await expect(notice).toHaveCount(0);
      expect(await controls()).toEqual(before);
      // The line is no fill, so a colour for the next fill needs no words.
      await tool("fill");
      await colour("Colour 9: light blue");
      await expect(notice).toHaveCount(0);
    });
  });

test("in Focus on a laptop the picture gets close to half the screen, under one bar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const studio = await picture(page, true);
  const row = page.getByTestId("workspace-context");
  const bar = row.getByTestId("studio-options-bar");
  await expect(bar.getByRole("radiogroup", { name: "Lens", exact: true })).toBeVisible();
  await expect(row.getByText("Trace an image", { exact: true }).first()).toBeVisible();
  // The colours and the draw order share the row under the picture.
  const colours = (await studio.getByTestId("studio-current-values").boundingBox())!;
  const order = (await studio.getByTestId("studio-scrubber").boundingBox())!;
  expect(order.x).toBeGreaterThanOrEqual(colours.x + colours.width - 1);
  expect(order.y).toBeLessThan(colours.y + colours.height);
  const { width, height } = await box(studio);
  expect((width * height) / (1280 * 720)).toBeGreaterThan(0.45);
  // The bar's keys are the editor's, and an open line leaves its options in reach.
  await studio.locator('button[data-tool="polygon"]').click();
  await studio.locator(".studio__stage").click({ position: { x: 300, y: 300 } });
  await expect(row.getByTestId("studio-path")).toBeVisible();
  await bar.getByTestId("studio-tool-filled").check();
  await bar.getByRole("radio", { name: "Visual", exact: true }).press("Escape");
  await expect(row.getByTestId("studio-path")).toHaveCount(0);
});

test("a stand-in answers in the Views tab and gives the tab back", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const studio = await picture(page, false);
  const tab = (name: string) =>
    studio
      .getByRole("radiogroup", { name: "Side panel", exact: true })
      .getByRole("radio", { name, exact: true });
  const probe = studio.getByTestId("studio-probe-toggle");
  await probe.click();
  await expect(tab("Views")).toHaveAttribute("aria-checked", "true");
  const readout = studio.getByTestId("views-panel").getByTestId("stand-in-probe-readout");
  await expect(readout).toBeVisible();
  await expect(readout.locator('[data-role="stand-in-verdict"]')).toBeVisible();
  await probe.click();
  await expect(tab("Items")).toHaveAttribute("aria-checked", "true");
});
