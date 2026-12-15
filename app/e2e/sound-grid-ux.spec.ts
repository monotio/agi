import { expect, test } from "./test.ts";
import { isolateStorage } from "./engineProbe.ts";
import type { Locator, Page } from "@playwright/test";

function soundPanel(page: Page): Locator {
  return page.getByTestId("workspace-sound").filter({ visible: true });
}

async function openSound(page: Page, focus: boolean): Promise<Locator> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Sound grid gestures");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  if (!focus) await page.getByTestId("workspace-parts").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.getByTestId("part-sound:1").click();
  if (focus) await page.getByTestId("workspace-focus").click();
  const panel = soundPanel(page);
  await expect(panel.getByTestId("sound-grid")).toBeVisible();
  return panel;
}

async function saved(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-saved")).toBeVisible();
  await expect(page.getByTestId("workspace-saved")).toHaveText(/^(?:Saved|Draft saved)$/);
}

async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

function notePoint(
  box: { x: number; y: number },
  start: number,
  duration: number,
  row: number,
  part: "body" | "edge",
): { x: number; y: number } {
  const stepTicks = 15;
  const left = 64 + (start / stepTicks) * 26 + 1;
  const right = left + Math.max(1, (duration / stepTicks) * 26 - 2);
  return {
    x: box.x + (part === "body" ? (left + right) / 2 : right - 1),
    y: box.y + 24 + row * 20 + 10,
  };
}

async function drag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  options: { alt?: boolean; escape?: boolean } = {},
): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  if (options.alt) await page.keyboard.down("Alt");
  await page.mouse.move(to.x, to.y, { steps: 8 });
  if (options.escape) await page.keyboard.press("Escape");
  await page.mouse.up();
  if (options.alt) await page.keyboard.up("Alt");
}

async function expectNote(
  page: Page,
  panel: Locator,
  tick: number,
  pitch: string,
  length: number,
): Promise<void> {
  await panel.getByRole("button", { name: "Tracker", exact: true }).click();
  await expect(panel.getByLabel(`Voice 1, tick ${tick}, note`, { exact: true })).toHaveValue(pitch);
  await expect(
    panel.getByLabel(`Voice 1, tick ${tick}, length in ticks`, { exact: true }),
  ).toHaveValue(String(length));
  await panel.getByRole("button", { name: "Grid", exact: true }).click();
  await expect(panel.getByTestId("sound-grid")).toBeVisible();
  await saved(page);
}

test("piano-roll notes move, resize, cancel and bypass snap with a compact header @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  const panel = await openSound(page, true);
  const header = panel.locator(".sound-header");
  const headerHeight = () => header.evaluate((element) => element.getBoundingClientRect().height);
  await expect.poll(headerHeight).toBeLessThanOrEqual(84);
  await header.screenshot({ path: test.info().outputPath("sound-header-1063.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(headerHeight).toBeLessThanOrEqual(84);
  await header.screenshot({ path: test.info().outputPath("sound-header-1440.png") });

  await panel.getByLabel("Snap", { exact: true }).selectOption("8");
  const grid = panel.getByTestId("sound-grid");
  let box = await grid.boundingBox();
  expect(box).not.toBeNull();
  const row = 12;
  const y = box!.y + 24 + row * 20 + 10;
  await page.mouse.move(box!.x + 64 + 8 * 26 + 4, y);
  await page.mouse.down();
  await page.mouse.move(box!.x + 64 + 11 * 26 + 12, y, { steps: 8 });
  await page.mouse.up();
  await saved(page);

  box = await grid.boundingBox();
  const body = notePoint(box!, 120, 60, row, "body");
  const edge = notePoint(box!, 120, 60, row, "edge");
  await page.mouse.move(body.x, body.y);
  await nextFrame(page);
  await expect(grid).toHaveCSS("cursor", "grab");
  await page.mouse.move(edge.x, edge.y);
  await nextFrame(page);
  await expect(grid).toHaveCSS("cursor", "ew-resize");
  const panelBox = await panel.boundingBox();
  await page.screenshot({
    path: test.info().outputPath("sound-note-hover.png"),
    clip: {
      x: panelBox!.x,
      y: panelBox!.y,
      width: Math.min(panelBox!.width, 1000),
      height: Math.min(panelBox!.height, 520),
    },
    animations: "disabled",
  });

  await page.mouse.move(body.x, body.y);
  await page.mouse.down();
  await page.mouse.move(body.x, body.y - 40, { steps: 8 });
  await nextFrame(page);
  await expect(grid).toHaveCSS("cursor", "grabbing");
  await page.mouse.up();
  await saved(page);
  await expectNote(page, panel, 120, "D5", 60);

  box = await grid.boundingBox();
  const horizontal = notePoint(box!, 120, 60, 10, "body");
  await drag(page, horizontal, { x: horizontal.x + 52, y: horizontal.y });
  await saved(page);
  await expectNote(page, panel, 150, "D5", 60);

  box = await grid.boundingBox();
  const fine = notePoint(box!, 150, 60, 10, "body");
  await drag(page, fine, { x: fine.x + 4, y: fine.y }, { alt: true });
  await saved(page);
  await expectNote(page, panel, 152, "D5", 60);

  await panel.getByRole("button", { name: "Grid", exact: true }).click();
  box = await grid.boundingBox();
  const fineDraw = { x: box!.x + 64 + 24 * 26 + 4, y: box!.y + 24 + 8 * 20 + 10 };
  await page.keyboard.down("Alt");
  await page.mouse.move(fineDraw.x, fineDraw.y);
  await page.mouse.down();
  await page.mouse.move(fineDraw.x + 4, fineDraw.y, { steps: 2 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await saved(page);
  await expectNote(page, panel, 362, "E5", 3);

  box = await grid.boundingBox();
  const resize = notePoint(box!, 152, 60, 10, "edge");
  await drag(page, resize, { x: resize.x - 26, y: resize.y });
  await saved(page);
  await expectNote(page, panel, 152, "D5", 43);

  box = await grid.boundingBox();
  const cancelled = notePoint(box!, 152, 43, 10, "body");
  await drag(page, cancelled, { x: cancelled.x + 52, y: cancelled.y }, { escape: true });
  await expectNote(page, panel, 152, "D5", 43);

  box = await grid.boundingBox();
  const click = notePoint(box!, 152, 43, 10, "body");
  await page.mouse.click(click.x, click.y);
  await saved(page);
  await panel.getByRole("button", { name: "Tracker", exact: true }).click();
  await expect(panel.getByLabel("Voice 1, tick 152, note", { exact: true })).toHaveValue("Rest");

  await panel.getByRole("button", { name: "Grid", exact: true }).click();
  box = await grid.boundingBox();
  const drawRightClick = { x: box!.x + 64 + 20 * 26 + 4, y: box!.y + 24 + row * 20 + 10 };
  await page.mouse.click(drawRightClick.x, drawRightClick.y);
  await saved(page);
  const rightClick = notePoint(box!, 300, 15, row, "body");
  await page.mouse.click(rightClick.x, rightClick.y, { button: "right" });
  await saved(page);
  await panel.getByRole("button", { name: "Tracker", exact: true }).click();
  await expect(panel.getByLabel("Voice 1, tick 300, note", { exact: true })).toHaveValue("Rest");

  await panel.getByRole("button", { name: "Grid", exact: true }).click();
  box = await grid.boundingBox();
  await page.mouse.click(box!.x + 64 + 30 * 26 + 4, box!.y + 24 + row * 20 + 10);
  await saved(page);
  const later = panel.getByRole("button", { name: /Later/ });
  await expect(later).toBeEnabled();
  await later.click();
  await expect(panel.locator(".sound-pages")).toContainText("Steps 33–35");
});

test("the compact sound header wraps without horizontal overflow on a phone @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openSound(page, false);
  const header = panel.locator(".sound-header");
  await expect(header).toBeVisible();
  await expect
    .poll(() =>
      header.evaluate((element) =>
        Math.max(
          element.scrollWidth - element.clientWidth,
          ...[...element.querySelectorAll<HTMLElement>(".sound-row")].map(
            (row) => row.scrollWidth - row.clientWidth,
          ),
        ),
      ),
    )
    .toBeLessThanOrEqual(0);
  await header.screenshot({ path: test.info().outputPath("sound-header-phone.png") });
});
