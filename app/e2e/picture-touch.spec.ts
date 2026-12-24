import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { open, start } from "./pictureWorkspaceShared.ts";

/**
 * A finger draws in the PICTURE editor as a mouse does, on a phone and a tablet. Playwright sends
 * real touch drags through Chromium only, so these run there: the browser itself decides whether a
 * touch draws, scrolls or zooms.
 */
type Spot = readonly [x: number, y: number];

/** One finger per path, moving together from the first spot to the second. */
async function touch(page: Page, cdp: CDPSession, ...paths: (readonly [Spot, Spot])[]) {
  const steps = 12;
  const at = (step: number) =>
    paths.map(([from, to], id) => ({
      x: from[0] + ((to[0] - from[0]) * step) / steps,
      y: from[1] + ((to[1] - from[1]) * step) / steps,
      id,
    }));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let step = 1; step <= steps; step++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(step) });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

for (const [width, height] of [
  [390, 844],
  [1180, 820],
] as const)
  test.describe(`${width}×${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

    test("a finger draws, moves an item and pans the picture; two fingers zoom the page", async ({
      page,
    }) => {
      await start(page);
      await open(page, "part-room:1:picture:1");
      const studio = page.getByTestId("picture-studio").filter({ visible: true });
      const pixels = studio.locator(".studio-pane__pixels").first();
      await expect(pixels).toBeVisible();
      const cdp = await page.context().newCDPSession(page);
      const tool = (id: string) => studio.locator(`button[data-tool="${id}"]`).click();
      const spot = async (x: number, y: number): Promise<Spot> => {
        const box = (await pixels.boundingBox())!;
        return [box.x + ((x + 0.5) * box.width) / 160, box.y + ((y + 0.5) * box.height) / 168];
      };
      /** The colour a person sees at a cell of the picture. */
      const colour = (x: number, y: number) =>
        pixels.evaluate(
          (canvas: HTMLCanvasElement, [px, py]) =>
            [
              ...canvas
                .getContext("2d")!
                .getImageData(
                  Math.floor(((px! + 0.5) * canvas.width) / 160),
                  Math.floor(((py! + 0.5) * canvas.height) / 168),
                  1,
                  1,
                ).data,
            ].join(),
          [x, y],
        );
      const RED = "255,85,85,255";
      const undo = page.getByTestId("workspace-undo");

      await tool("rect");
      await studio.locator('.workspace-palette [data-colour="12"]').click();
      expect(await colour(40, 120)).not.toBe(RED);
      await touch(page, cdp, [await spot(40, 120), await spot(80, 150)]);
      await expect.poll(() => colour(40, 120)).toBe(RED);
      expect(await colour(80, 150)).toBe(RED);

      // A tap selects the new rectangle; a drag puts it down where the finger lifts.
      await tool("select");
      await page.touchscreen.tap(...(await spot(40, 130)));
      await touch(page, cdp, [await spot(40, 130), await spot(50, 130)]);
      await expect.poll(() => colour(50, 120)).toBe(RED);
      expect(await colour(40, 130)).not.toBe(RED);

      await undo.click();
      await undo.click();
      await expect.poll(() => colour(40, 120)).not.toBe(RED);
      await tool("brush");
      await touch(page, cdp, [await spot(40, 120), await spot(80, 150)]);
      await expect.poll(() => colour(60, 135)).toBe(RED);
      await undo.click();
      await expect.poll(() => colour(60, 135)).not.toBe(RED);

      // A phone's editor is taller than its place: a finger beside the picture still scrolls it.
      if (width < 600) {
        const row = (await studio.locator(".workspace-palette").boundingBox())!;
        const from: Spot = [row.x + row.width / 2, row.y + row.height / 2];
        await touch(page, cdp, [from, [from[0], from[1] - 120]]);
        await expect
          .poll(() => studio.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(40);
        await studio.evaluate((element) => element.scrollTo(0, 0));
      }

      // Zoomed in, Hand drags the picture along under the finger.
      const zoom = page.getByRole("group", { name: "Zoom", exact: true });
      for (let step = 0; step < 5; step++)
        await zoom.getByRole("button", { name: "Zoom in", exact: true }).click();
      const near = (await pixels.boundingBox())!;
      const stage = (await studio.locator(".studio__stage").boundingBox())!;
      const middle: Spot = [stage.x + stage.width / 2, stage.y + stage.height / 2];
      await tool("hand");
      await touch(page, cdp, [middle, [middle[0] - 60, middle[1] - 40]]);
      await expect.poll(async () => (await pixels.boundingBox())!.x).toBeLessThan(near.x - 40);
      expect((await pixels.boundingBox())!.y).toBeLessThan(near.y - 20);
      await zoom.getByRole("button", { name: "Zoom to fit", exact: true }).click();

      // Two fingers are the browser's: the page zooms, and no tool leaves anything behind.
      const scale = () => page.evaluate(() => visualViewport!.scale);
      const art = () => pixels.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL());
      const before = await art();
      for (const id of ["rect", "fill", "line", "polygon", "pipette"]) {
        await tool(id);
        await touch(
          page,
          cdp,
          [await spot(60, 80), await spot(15, 80)],
          [await spot(100, 80), await spot(145, 80)],
        );
        await expect.poll(scale).toBeGreaterThan(1.2);
        await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
        await expect.poll(scale).toBe(1);
        expect(await art(), id).toBe(before);
        await expect(page.getByTestId("studio-path"), id).toHaveCount(0);
        await expect(page.getByTestId("studio-notice"), id).toHaveCount(0);
      }
      // A tap still pours.
      await tool("fill");
      await page.touchscreen.tap(...(await spot(60, 80)));
      await expect.poll(art).not.toBe(before);
    });
  });
