import { workspaceDocument, openWorkspaceLogic, clickPictureCell } from "./workspaceShared.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { buildTutorial } from "../../games/adventure-department/game.ts";
import { openContainer } from "../../src/container/container.ts";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import {
  enterCreateMode,
  openGameOptions,
  openWorldMap,
  isolateStorage,
  waitForRoom,
  workspaceUpdated,
  workspaceSaved,
} from "./engineProbe.ts";

async function picture(page: Page) {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  return studio;
}
async function cell(page: Page, x: number, y: number) {
  const pane = page.locator(".studio-pane").last();
  // The workspace can still be settling (the game revealing, the tool bar
  // growing): a box measured mid-transition gives stale click points.
  await expect(async () => {
    const before = (await pane.boundingBox())!;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(await pane.boundingBox()).toEqual(before);
  }).toPass();
  const box = (await pane.boundingBox())!;
  return { x: box.x + ((x + 0.5) * box.width) / 160, y: box.y + ((y + 0.5) * box.height) / 168 };
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  const start = await cell(page, ...from);
  const end = await cell(page, ...to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 4 });
  await page.mouse.up();
}
async function lens(studio: Locator, name: string) {
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name, exact: true })
    .click();
}
for (const width of [1063, 1440, 390]) {
  test.describe(`${width} PICTURE`, () => {
    test.use({ hasTouch: width === 390 });
    test(`PICTURE inspector and metadata fit ${width}${width === 390 ? " @phone" : width === 1063 ? " @webkit-desktop" : ""}`, async ({
      page,
    }) => {
      await page.setViewportSize({
        width,
        height: width === 1063 ? 815 : width === 1440 ? 900 : 844,
      });
      const studio = await picture(page);
      if (width === 1440) {
        await expect(page.locator(".play-area")).toBeVisible();
        const game = (await page.locator(".play-area").boundingBox())!;
        const editor = (await page.getByTestId("workspace-editor").boundingBox())!;
        // Side by side is the default arrangement on >= 1200px viewports.
        expect(editor.x).toBeGreaterThanOrEqual(game.x + game.width);
        // The editor is as high as the game and the parts list under it.
        const parts = (await page.getByTestId("parts-list").boundingBox())!;
        expect(editor.y).toBeCloseTo(game.y, 0);
        expect(editor.height).toBeCloseTo(game.height + parts.height, 0);
      }
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: test.info().outputPath(`picture-${width}.png`) });
      await studio.getByRole("radio", { name: "Inspector", exact: true }).click();
      await expect(studio.locator(".studio__inspector")).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`inspector-${width}.png`) });
      // Size and the AGI profile sit quietly in the shared status bar.
      const status = page.getByTestId("workspace-status");
      await expect(status).toContainText("bytes");
      await expect(status).toContainText("AGI 2.936");
      // Share is a rare action in the frame's ⋯ menu.
      await page.getByTestId("workspace-more").click();
      await expect(page.getByTestId("studio-share-still")).toBeVisible();
      await page.keyboard.press("Escape");
    });
  });
}
test.describe("phone Items", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("Items rows remain visible and select an item on a phone @phone", async ({ page }) => {
    const studio = await picture(page);
    const row = studio.locator('[role="treeitem"][data-row]').first();
    // The transport sits under the canvas; on a phone the Items list scrolls to it.
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeVisible();
    await row.evaluate(() => document.fonts.ready);
    await row.click({ trial: true });
    await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(row).toBeInViewport({ ratio: 1 });
    await studio.getByRole("searchbox", { name: "Filter items" }).fill("Marble bust");
    const bust = studio.locator('[role="treeitem"][data-row]').first();
    await expect(bust).toBeVisible();
    await bust.click();
    await studio.getByRole("radio", { name: "Inspector", exact: true }).click();
    await expect(studio.getByTestId("item-label")).toBeVisible();
    await expect(studio.getByTestId("item-label")).toHaveValue("Marble bust");
    await expect(page.getByTestId("studio-status")).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("phone-selected-item.png") });
  });
});
for (const width of [1063, 390]) {
  test.describe(`${width} Rebuilt`, () => {
    test.use({
      viewport: { width, height: width === 1063 ? 815 : width === 1440 ? 900 : 844 },
      hasTouch: width === 390,
    });
    test(`a native picture explains its Rebuilt source in the workspace${width === 390 ? " @phone" : ""}`, async ({
      page,
    }) => {
      await picture(page);
      const bytes = openContainer(new Map(Object.entries(buildTutorial().files))).getResource(
        "picture",
        1,
      )!;
      await page.evaluate(
        async (payload) => {
          const session = (
            window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
          ).__AGI_PROJECT__.getSession();
          await session.submit({
            proposal: session.model.propose(session.model.capture(), "Native picture", [
              { key: "picture:1", content: new Uint8Array(payload) },
            ]),
            label: "Native picture",
            origin: "picture",
            author: "creator",
          });
        },
        [...bytes],
      );
      // The first accepted edit saves a personal copy and updates the workspace header.
      await workspaceSaved(page);
      await expect(page).toHaveURL(/#create\/remix-/);
      const rebuilt = page.getByTestId("studio-source-kind");
      await expect(rebuilt).toBeVisible();
      await expect(rebuilt).toContainText("Rebuilt");
      const term = rebuilt.locator('[data-term="rebuilt"]');
      await expect(term).toBeVisible();
      if (width === 390) await term.tap();
      else await term.click();
      const pop = page.getByTestId("explain-pop");
      await expect(pop).toBeVisible();
      await pop.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      await expect(pop).toBeVisible();
      await page.screenshot({ path: test.info().outputPath("rebuilt-picture.png") });
    });
  });
}
test("Focus gives the PICTURE canvas more room @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  const studio = await picture(page);
  const before = (await studio.locator(".studio__stage").boundingBox())!;
  await page.getByTestId("workspace-focus").click();
  const after = (await studio.locator(".studio__stage").boundingBox())!;
  expect(after.width * after.height).toBeGreaterThan(before.width * before.height * 1.2);
});
test("draw order, Split and Priority bands are reachable in the workspace @phone", async ({
  page,
}) => {
  const studio = await picture(page);
  // The draw-order transport is on by default; the Items list's Draw order only sorts the list.
  await expect(studio.getByTestId("studio-scrubber")).toBeVisible();
  await studio.getByRole("button", { name: "Draw order", exact: true }).click();
  await expect(studio.getByTestId("studio-scrubber")).toBeVisible();
  await studio
    .getByTestId("studio-options-bar")
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  const split = studio.getByRole("radio", { name: "Split", exact: true });
  if (await split.isVisible()) {
    await split.click();
    await expect(studio.locator(".studio-pane")).toHaveCount(2);
    await expect(studio.getByRole("button", { name: "Band lines", exact: true })).toBeVisible();
  } else {
    const viewMenu = studio.getByRole("button", { name: "View", exact: true });
    await viewMenu.click();
    await page.getByRole("menuitemradio", { name: "Split", exact: true }).click();
    await expect(studio.locator(".studio-pane")).toHaveCount(2);
    await expect(
      page.getByRole("menuitemcheckbox", { name: "Band lines", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
});
/**
 * Everything showing on the picture's rect that is not the picture's own
 * layers (its pixels, its overlay in picture coordinates and the open path's
 * points): a button, a hint or a label over the picture, even one the pointer
 * passes through.
 */
async function overPicture(studio: Locator): Promise<string[]> {
  return studio
    .locator(".studio-pane")
    .last()
    .evaluate((pane) => {
      const box = pane.getBoundingClientRect();
      const own = ".studio-pane__pixels, .studio-pane__overlay, .tool-overlay";
      const found: string[] = [];
      for (const element of document.body.querySelectorAll("*")) {
        if (element.contains(pane) || element.closest(own)) continue;
        if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        // What shows of it: its box, cut by every scrolling or clipping box around it.
        const r = element.getBoundingClientRect();
        let { left, top, right, bottom } = r;
        for (let up = element.parentElement; up; up = up.parentElement) {
          if (getComputedStyle(up).overflow === "visible") continue;
          const clip = up.getBoundingClientRect();
          left = Math.max(left, clip.left);
          top = Math.max(top, clip.top);
          right = Math.min(right, clip.right);
          bottom = Math.min(bottom, clip.bottom);
        }
        if (right <= left || bottom <= top) continue;
        if (right <= box.left || left >= box.right || bottom <= box.top || top >= box.bottom)
          continue;
        found.push(
          `${element.tagName.toLowerCase()}.${element.getAttribute("class")}: ${element.textContent}`,
        );
      }
      return found;
    });
}
async function clickPoints(studio: Locator, points: readonly (readonly [number, number])[]) {
  for (const [x, y] of points) await clickPictureCell(studio, x, y);
}
const LINE = [
  [40, 110],
  [60, 115],
  [70, 120],
] as const;
test("while a line is open only its points sit on the picture; Done, Enter and a double-click finish it @webkit-desktop", async ({
  page,
}) => {
  const studio = await picture(page);
  const context = page.getByTestId("workspace-context");
  const lines = () =>
    workspaceDocument(page, "picture:1").then((text) => text.match(/^line /gm)?.length ?? 0);
  const before = await lines();
  await studio.locator('button[data-tool="line"]').click();
  await clickPoints(studio, LINE);
  // The cursor moves on past the last point: the next segment is the picture's own pixels.
  const pane = studio.locator(".studio-pane").last();
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + (100.5 * box.width) / 160, box.y + (130.5 * box.height) / 168);
  const path = context.getByTestId("studio-path");
  await expect(path).toBeVisible();
  await expect(path).toContainText("Line · 3 points");
  expect(await overPicture(studio)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("line-open.png") });
  const undo = path.getByRole("button", { name: "Undo point", exact: true });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(path).toContainText("Line · 2 points");
  await clickPictureCell(studio, 70, 120);
  const done = path.getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeVisible();
  await done.click();
  await expect(path).toHaveCount(0);
  await expect.poll(lines).toBe(before + 1);

  // Enter finishes the next one, a double-click on its last point the one after.
  await clickPoints(studio, [
    [40, 130],
    [60, 135],
  ]);
  await expect(path).toContainText("Line · 2 points");
  await page.keyboard.press("Enter");
  await expect(path).toHaveCount(0);
  await expect.poll(lines).toBe(before + 2);
  await clickPictureCell(studio, 40, 150);
  const end = await pane.boundingBox();
  await pane.dblclick({
    position: { x: (60.5 * end!.width) / 160, y: (150.5 * end!.height) / 168 },
  });
  await expect(path).toHaveCount(0);
  await expect.poll(lines).toBe(before + 3);
  await workspaceUpdated(page);
});
test("a polygon finishes with Done in the context row and its point menu names Delete shape @phone", async ({
  page,
}) => {
  const studio = await picture(page);
  const polygon = studio.locator('button[data-tool="polygon"]');
  await polygon.click();
  await expect(polygon).toHaveAttribute("aria-pressed", "true");
  await clickPoints(studio, [
    [40, 110],
    [70, 110],
    [70, 140],
    [40, 140],
  ]);
  const path = page.getByTestId("workspace-context").getByTestId("studio-path");
  await expect(path).toBeVisible();
  await expect(path).toContainText("Polygon · 4 points");
  expect(await overPicture(studio)).toEqual([]);
  const done = path.getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeVisible();
  await done.click();
  await expect(path).toHaveCount(0);
  await workspaceUpdated(page);
  const point = studio.locator('button[data-tool="point"]');
  await point.click();
  await expect(point).toHaveAttribute("aria-pressed", "true");
  const handles = studio.locator("[data-point]");
  await expect(handles).toHaveCount(4);
  await handles.nth(1).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Delete shape", exact: true })).toBeVisible();
  const remove = page.getByRole("menuitem", { name: "Delete point", exact: true });
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(handles).toHaveCount(3);
  await workspaceUpdated(page);
});
test.describe("phone drawing", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  for (const tool of ["line", "polygon"] as const)
    test(`a ${tool} drawn on a phone keeps the picture clear and finishes with Done under it @phone`, async ({
      page,
    }) => {
      const studio = await picture(page);
      await studio.locator(`button[data-tool="${tool}"]`).click();
      const pane = studio.locator(".studio-pane").last();
      await clickPictureCell(studio, 40, 110);
      // The first point never moves the picture: the next tap lands where it is aimed.
      const first = (await pane.boundingBox())!;
      await clickPoints(studio, [
        [80, 100],
        [90, 140],
      ]);
      expect(await pane.boundingBox()).toEqual(first);
      const path = page.getByTestId("workspace-context").getByTestId("studio-path");
      await expect(path).toBeVisible();
      await expect(path).toContainText(`${tool === "line" ? "Line" : "Polygon"} · 3 points`);
      await expect(path).toBeInViewport();
      expect(await overPicture(studio)).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`phone-${tool}-open.png`) });
      const done = path.getByRole("button", { name: "Done", exact: true });
      await expect(done).toBeVisible();
      await done.tap();
      await expect(path).toHaveCount(0);
      await workspaceUpdated(page);
    });
});
test("the Priority lens shows doors and runs a real test with Play here @phone", async ({
  page,
}) => {
  const studio = await picture(page);
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  await expect(studio.getByTestId("walk-panel")).toBeVisible();
  await expect(studio.getByTestId("walk-door").first()).toBeVisible();
  await studio.locator('[data-role="test-walk"] button').first().click();
  for (const [x, y] of [
    [80, 140],
    [100, 140],
  ]) {
    const p = await cell(page, x!, y!);
    await page.mouse.click(p.x, p.y);
  }
  await expect(studio.getByTestId("walk-result")).toBeVisible();
  await expect(studio.getByTestId("walk-result-title")).toBeVisible();
  await expect(studio.getByTestId("walk-result-title")).toHaveText("Reached");
  const status = page.locator(".studio__status");
  await expect(status).toBeVisible();
  await expect(status).toContainText("Reached");
  await expect(studio.getByTestId("walk-play-here")).toBeVisible();
  await studio.getByTestId("walk-play-here").click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await studio.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(status).not.toContainText("Now click the goal");
});
test("Create Inspector opens screen, state and timeline controls @phone", async ({ page }) => {
  await picture(page);
  const show = page.getByTestId("workspace-show-game");
  if (await show.isVisible()) await show.click();
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("settings-advanced").click();
  await page.getByTestId("settings-inspect").click();
  await expect(page.getByTestId("inspect-panel")).toBeVisible();
  for (const tab of ["state", "timeline", "screen"]) {
    await expect(page.getByTestId(`dbg-tab-${tab}`)).toBeVisible();
    await page.getByTestId(`dbg-tab-${tab}`).click();
  }
  await expect(page.getByTestId("dbg-mode-priority")).toBeVisible();
  await page.getByTestId("dbg-mode-priority").click();
  await expect(page.getByTestId("dbg-mode-blend")).toBeVisible();
  await page.getByTestId("dbg-mode-blend").click();
  await expect(page.getByTestId("dbg-mode-note")).toBeVisible();
  await expect(page.getByTestId("dbg-mode-note")).toHaveText(
    "Priority shading over the game, with control lines hatched",
  );
  await page.screenshot({ path: test.info().outputPath("game-inspector.png") });
});
test.describe(() => {
  // About the GPU stage, so it creates one (e2e/test.ts `gpuStage`).
  test.use({ gpuStage: true });

  test("splitter saves once on release and keeps the game buffer during drag @webkit-desktop", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await picture(page);
    await page.getByTestId("part-room:1:logic").click();
    await expect(
      page.getByTestId("workspace-logic-editor").locator(".monaco-editor"),
    ).toBeVisible();
    const separator = page.getByRole("separator", { name: "Editor width" });
    await expect(separator).toBeVisible();
    const before = await page.evaluate(() => ({
      stored: localStorage.getItem("monotio_agi.workspaceSplit.horizontal"),
      width: document.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!.width,
    }));
    const box = (await separator.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + 160, box.y + 40, { steps: 20 });
    expect(
      await page.evaluate(() => localStorage.getItem("monotio_agi.workspaceSplit.horizontal")),
    ).toBe(before.stored);
    expect(
      await page.getByTestId("gpu-canvas").evaluate((canvas: HTMLCanvasElement) => canvas.width),
    ).toBe(before.width);
    await page.mouse.up();
    expect(
      await page.evaluate(() => localStorage.getItem("monotio_agi.workspaceSplit.horizontal")),
    ).not.toBe(before.stored);
  });
});

async function drawLine(page: Page) {
  const studio = await picture(page);
  const show = page.getByTestId("workspace-show-game");
  if (await show.isVisible()) await show.click();
  await studio.locator('button[data-tool="line"]').click();
  for (const [x, y] of [
    [40, 110],
    [60, 115],
    [70, 120],
  ]) {
    const p = await cell(page, x!, y!);
    await page.mouse.click(p.x, p.y);
  }
  const done = page.getByTestId("studio-path").getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeVisible();
  await done.click();
  await workspaceUpdated(page);
  return studio;
}

test("item inspector saves name, colour, Lock and points and seeks a pixel's step @phone", async ({
  page,
}) => {
  const studio = await drawLine(page);
  await studio.getByRole("radio", { name: "Inspector", exact: true }).click();
  const name = studio.getByTestId("item-label");
  await expect(name).toBeVisible();
  await name.fill("Ridge");
  await name.press("Enter");
  // With Line in hand the colours are the next line's; Select makes them this item's.
  await studio.locator('button[data-tool="select"]').click();
  const colour = studio
    .getByRole("radiogroup", { name: "Palette", exact: true })
    .getByRole("radio", { name: /^Colour 12:/ });
  await expect(colour).toBeVisible();
  await colour.click();
  await expect(colour).toHaveAttribute("aria-checked", "true");
  await studio.getByTestId("item-lock").click();
  await expect(studio.getByTestId("item-lock")).toHaveAttribute("aria-pressed", "true");
  // A locked item keeps its colour, and the status line says why.
  await studio.locator('.workspace-palette [data-colour="4"]').click();
  await expect(page.locator(".workspace-status").getByTestId("studio-notice")).toContainText(
    "locked. Unlock it first.",
  );
  await expect(colour).toHaveAttribute("aria-checked", "true");
  await studio.getByTestId("item-lock").click();
  await studio.getByTestId("inspector-details").click();
  const x = studio.getByRole("spinbutton", { name: /^Point 1 of line .* x$/ });
  await expect(x).toBeVisible();
  await x.fill("61");
  await x.press("Tab");
  await expect(x).toHaveValue("61");
  await studio.locator('button[data-tool="select"]').click();
  const p = await cell(page, 40, 110);
  await page.mouse.click(p.x, p.y);
  const pixel = studio.locator('[data-role="pixel"]');
  await expect(pixel).toBeVisible();
  const writer = pixel.locator('button[title="Scrub to this step"]').first();
  await expect(writer).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("item-inspector.png") });
  await writer.click();
  await workspaceUpdated(page);
});

for (const key of ["Delete", "Backspace"] as const) {
  test(`${key} removes the selected line vertex @phone`, async ({ page }) => {
    const studio = await drawLine(page);
    await studio.locator('button[data-tool="point"]').click();
    const handles = studio.locator("[data-point]");
    await expect(handles).toHaveCount(3);
    await handles.nth(1).click();
    await page.keyboard.press(key);
    await expect(handles).toHaveCount(2);
    await workspaceUpdated(page);
  });
}
test("a point's context menu offers Delete point and Delete line @phone", async ({ page }) => {
  const studio = await drawLine(page);
  await studio.locator('button[data-tool="point"]').click();
  const handles = studio.locator("[data-point]");
  await expect(handles).toHaveCount(3);
  await handles.nth(1).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Delete line", exact: true })).toBeVisible();
  const remove = page.getByRole("menuitem", { name: "Delete point", exact: true });
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(handles).toHaveCount(2);
});

test("the picture's menu stays open under the mouse and runs what is clicked @webkit-desktop", async ({
  page,
}) => {
  const studio = await drawLine(page);
  await studio.locator('button[data-tool="point"]').click();
  const handles = studio.locator("[data-point]");
  await handles.nth(1).click({ button: "right" });
  const menu = page.getByTestId("canvas-menu");
  // The heading takes no focus in any browser, as a menu's buttons take none in Safari on a Mac.
  await menu.locator(".canvas-menu__head").click();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await menu.getByRole("menuitem", { name: "Delete point", exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(handles).toHaveCount(2);
});

test("Share picture downloads a Still and a Clip when recording is supported @phone", async ({
  page,
}) => {
  await picture(page);
  for (const kind of ["still", "clip"] as const) {
    await page.getByTestId("workspace-more").click();
    await expect(page.getByTestId(`studio-share-${kind}`)).toBeVisible();
    if (kind === "clip") {
      const supported = await page.evaluate(async () => {
        const path = "/src/studio/share/renderClip.ts";
        return (await import(path)).clipType() !== null;
      });
      if (!supported) {
        await expect(page.getByTestId("studio-share-clip")).toBeDisabled();
        await expect(page.getByTestId("studio-share-clip")).toHaveAttribute(
          "title",
          "Video recording is unavailable in this browser",
        );
        await page.keyboard.press("Escape");
        continue;
      }
    }
    await page.getByTestId(`studio-share-${kind}`).click();
    const dialog = page.getByTestId("studio-share-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("studio-share-file").waitFor({ state: "visible" });
    await expect(dialog.getByTestId("studio-share-file")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`share-${kind}.png`) });
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(kind === "still" ? /\.png$/ : /\.(webm|mp4)$/);
    expect(await download.failure()).toBeNull();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
  }
});

test("Walk edits a door box and an edge exit and shows drawing errors beside the controls @phone", async ({
  page,
}) => {
  const studio = await picture(page);
  // The zoom control rides the shared status bar.
  const level = page.locator(".ui-zoom__level");
  await expect(level).toBeVisible();
  await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  await expect(level).toHaveText("100%");
  await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(level).toHaveText("200%");
  const focus = page.getByTestId("workspace-focus");
  await expect(focus).toBeVisible();
  await focus.click();
  await expect(page.locator(".play-area")).toBeHidden();
  await page
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  const door = studio.locator('button[data-tool="door"]');
  await expect(door).toBeVisible();
  await expect(door).toBeEnabled();
  await door.click();
  const from = await cell(page, 120, 130),
    to = await cell(page, 145, 150);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await expect(studio.locator('[data-testid="walk-door"][data-door="door-1"]')).toBeVisible();
  await focus.click();
  await expect(page.locator(".play-area")).toBeVisible();
  const box = studio.getByTestId("door-box-x1");
  await expect(box).toBeVisible();
  await box.fill("121");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        return session.workingSnapshot().read("logic:1")?.content;
      }),
    )
    .toContain("posn(o0, 120, 130, 145, 150)");
  await expect(box, "the saved draft preserves text before blur").toHaveValue("121");
  await box.press("Tab");
  await expect(box).toHaveValue("121");
  await workspaceUpdated(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        return session.capture().snapshot.lastAdmissibleBuild?.documents()["logic:1"];
      }),
    )
    .toContain("posn(o0, 121, 130, 145, 150)");
  const right = studio.getByTestId("door-box-x2");
  await right.fill("999");
  await right.press("Tab");
  await expect(page.getByTestId("studio-notice")).toContainText("Door edit rejected");
  await expect(right, "a refused field keeps the text for correction").toHaveValue("999");
  await right.fill("144");
  await right.press("Tab");
  await workspaceUpdated(page);
  await expect(box).toHaveValue("121");
  await expect(right).toHaveValue("144");
  await focus.click();
  await expect(page.locator(".play-area")).toBeHidden();
  const edge = studio.locator('button[data-tool="edge"]');
  await expect(edge).toBeVisible();
  await edge.click();
  const left = await cell(page, 0, 140);
  await page.mouse.click(left.x, left.y);
  await expect(studio.locator('[data-testid="walk-door"][data-door="exit-west-1"]')).toBeVisible();
  await workspaceUpdated(page);
  await door.click();
  const spot = await cell(page, 120, 130);
  await page.mouse.click(spot.x, spot.y);
  const notice = page.getByTestId("studio-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("needs some width and height");
  await page.screenshot({ path: test.info().outputPath("walk-doors.png") });
});

test("a door keeps an unfinished box number when its saved LOGIC refreshes @phone", async ({
  page,
}) => {
  const studio = await picture(page);
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  await studio.locator('button[data-tool="door"]').click();
  const from = await cell(page, 120, 130),
    to = await cell(page, 145, 150);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  const box = studio.getByTestId("door-box-x1");
  await expect(box).toBeVisible();
  await workspaceUpdated(page);
  await box.fill("121");
  await page.evaluate(async () => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const snapshot = session.model.capture();
    await session.submit({
      proposal: session.model.propose(snapshot, "Add a room note", [
        { key: "logic:1", content: `${snapshot.read("logic:1")!.content}\n// A room note\n` },
      ]),
      label: "Add a room note",
      origin: "logic",
      author: "creator",
    });
  });
  await workspaceUpdated(page);
  await expect(box).toHaveValue("121");
  await box.press("Tab");
  await workspaceUpdated(page);
  await expect(box).toHaveValue("121");
});

test("stand-in readout and an item's priority controls are reachable @phone", async ({ page }) => {
  const studio = await picture(page);
  await studio.getByRole("searchbox", { name: "Filter items" }).fill("Marble bust");
  await studio.locator('[role="treeitem"][data-row]').first().click();
  await studio.getByRole("radio", { name: "Inspector", exact: true }).click();
  await studio
    .getByTestId("studio-options-bar")
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  const pen = studio.getByRole("radiogroup", { name: "Priority pen", exact: true });
  const distance = pen.getByRole("radio", { name: "Distance", exact: true });
  await expect(distance).toBeVisible();
  await distance.click();
  await expect(distance).toHaveAttribute("aria-checked", "true");
  const band = studio.getByRole("slider", { name: "Priority band", exact: true });
  await expect(band).toBeVisible();
  await band.fill("8");
  await expect(band).toHaveValue("8");
  await studio.getByTestId("studio-probe-toggle").click();
  await expect(studio.getByTestId("stand-in-probe-readout")).toBeVisible();
});

test("an empty picture names the next drawing action @phone", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await workspaceUpdated(page);
  await page.evaluate(async () => {
    const session = (
      window as unknown as {
        __AGI_PROJECT__: {
          getSession(): ProjectSession;
        };
      }
    ).__AGI_PROJECT__.getSession();
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Blank picture", [
        { key: "picture:1", content: "end" },
      ]),
      label: "Blank picture",
      origin: "picture",
      author: "creator",
    });
  });
  await page.getByTestId("part-room:1:picture:1").click();
  const empty = page.locator(".item-list__empty");
  await expect(empty).toBeVisible();
  await expect(empty).toHaveText("Nothing drawn yet.");
});

test("drawing preserves invalid room LOGIC and Walk refuses to overwrite it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await picture(page);
  const source = (await workspaceDocument(page, "logic:1")) + "\nunknown.opcode();";
  await page.evaluate(async (source) => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    await session.stage([{ key: "logic:1", content: source }]);
    await session.drafts().flush();
  }, source);
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  await studio.locator('button[data-tool="line"]').click();
  for (const [x, y] of [
    [40, 110],
    [60, 115],
  ]) {
    const p = await cell(page, x!, y!);
    await page.mouse.click(p.x, p.y);
  }
  await page.getByTestId("studio-path").getByRole("button", { name: "Done", exact: true }).click();
  await workspaceSaved(page);
  expect(await workspaceDocument(page, "logic:1")).toBe(source);
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  await studio.locator('button[data-tool="door"]').click();
  const from = await cell(page, 120, 130),
    to = await cell(page, 145, 150);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  const notice = page.getByTestId("studio-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Fix the room’s LOGIC before changing its doors.");
  expect(await workspaceDocument(page, "logic:1")).toBe(source);
});

// The retired live-edit tip is replaced by the Update game count, dots and
// private stage overlay assertions in workspace-update.spec.ts.

test("Undo takes back a door and a line in the order they were made @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const studio = await picture(page);
  const lens = studio.getByRole("radiogroup", { name: "Lens", exact: true });
  const both = async () => [
    await workspaceDocument(page, "picture:1"),
    await workspaceDocument(page, "logic:1"),
  ];
  const states = [await both()];
  const made = async () => {
    await expect.poll(both).not.toEqual(states.at(-1));
    states.push(await both());
  };
  const door = async (x: number) => {
    await lens.getByRole("radio", { name: "Priority", exact: true }).click();
    await studio.locator('button[data-tool="door"]').click();
    const from = await cell(page, x, 130);
    const to = await cell(page, x + 15, 150);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
    await made();
  };
  await door(120);
  await lens.getByRole("radio", { name: "Visual", exact: true }).click();
  await studio.locator('button[data-tool="line"]').click();
  await clickPictureCell(studio, 40, 110);
  await clickPictureCell(studio, 60, 115);
  await page.keyboard.press("Enter");
  await made();
  await door(90);

  // One press takes back one change and no more: the state still stands once it is saved.
  const press = async (keys: string, state: string[]) => {
    await page.keyboard.press(keys);
    await expect.poll(both).toEqual(state);
    await workspaceSaved(page);
    expect(await both()).toEqual(state);
  };
  await studio.locator(".studio__stage").focus();
  for (const state of states.slice(0, -1).reverse()) await press("ControlOrMeta+z", state);
  for (const state of states.slice(1)) await press("ControlOrMeta+Shift+z", state);
});

test("a door follows its item, and one Undo takes both back @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const studio = await picture(page);
  /** The plaque in the drawing, the door in the room's LOGIC and the box on the picture. */
  const state = async () => ({
    art: /@item plaque [\s\S]*?rect (\d+),/.exec(await workspaceDocument(page, "picture:1"))?.[1],
    door: /posn\(o0, (\d+), \d+, \d+, \d+\)/.exec(
      (await workspaceDocument(page, "logic:1")).split("@rule door-1")[1] ?? "",
    )?.[1],
    box: await studio.locator('[data-door="door-1"] .walk-overlay__box').getAttribute("x"),
  });
  const settled = async (art: string, door: string) => {
    await expect.poll(state).toEqual({ art, door, box: door });
    await workspaceSaved(page);
    expect(await state()).toEqual({ art, door, box: door });
  };
  await lens(studio, "Priority");
  await studio.locator('button[data-tool="door"]').click();
  await drag(page, [120, 130], [145, 150]);
  await studio.getByTestId("door-follows").selectOption("plaque");
  await settled("72", "120");
  await workspaceUpdated(page);

  await lens(studio, "Visual");
  await studio.getByRole("button", { name: "Select", exact: true }).click();
  await clickPictureCell(studio, 72, 81);
  await studio.locator(".studio__stage").focus();
  // The second move starts before the first is saved.
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await lens(studio, "Priority");
  await settled("70", "118");
  await workspaceUpdated(page);
  await settled("70", "118");

  await lens(studio, "Visual");
  await drag(page, [70, 81], [65, 81]);
  await lens(studio, "Priority");
  await settled("65", "113");
  await page.keyboard.press("ControlOrMeta+z");
  await settled("70", "118");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await settled("65", "113");

  // A door that follows nothing stays, also when the art is back where the door once followed it.
  await studio.locator('[data-testid="walk-door"][data-door="door-1"]').click();
  await studio.getByTestId("door-follows").selectOption("");
  await lens(studio, "Visual");
  await clickPictureCell(studio, 65, 81);
  await drag(page, [65, 81], [70, 81]);
  await lens(studio, "Priority");
  await settled("70", "113");
});

test("Undo takes a door's new flag back, and moving its art leaves the names alone @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const studio = await picture(page);
  const names = () => workspaceDocument(page, "bindings");
  const moveArt = async (from: number, to: number) => {
    await lens(studio, "Visual");
    await clickPictureCell(studio, from, 81);
    await drag(page, [from, 81], [to, 81]);
    await expect.poll(() => workspaceDocument(page, "picture:1")).toContain(`rect ${to},81`);
    await workspaceSaved(page);
    await lens(studio, "Priority");
  };
  const typeFlag = async () => {
    await studio.locator('[data-testid="walk-door"][data-door="door-1"]').click();
    const field = studio.getByRole("textbox", { name: "New flag name for the door's condition" });
    await field.fill("cellar_open");
    await field.press("Enter");
    await expect.poll(names).toContain("cellar_open");
    await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("isset(cellar_open)");
  };
  await lens(studio, "Priority");
  await studio.locator('button[data-tool="door"]').click();
  await drag(page, [120, 130], [145, 150]);
  await studio.getByTestId("door-follows").selectOption("plaque");
  await workspaceUpdated(page);
  const before = await names();
  const listed = studio.locator("option", { hasText: "cellar_open" });

  await typeFlag();
  await expect(listed).toHaveCount(1);
  await expect(page.getByTestId("studio-notice")).toBeVisible();
  await studio.locator(".studio__stage").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(names).toBe(before);
  await expect(listed).toHaveCount(0);
  await expect(page.getByTestId("studio-notice")).toHaveCount(0);
  await studio.getByRole("button", { name: "Select", exact: true }).click();
  await moveArt(72, 67);
  expect(await names()).toBe(before);

  // The same name works again, and its LOGIC and name go into the game together.
  await typeFlag();
  await moveArt(67, 70);
  expect(await names()).toContain("cellar_open");
  await workspaceUpdated(page);
});

test("a flag that Undo took back leaves the doors' list, also after a look at the World map", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const studio = await picture(page);
  await lens(studio, "Priority");
  await studio.locator('button[data-tool="door"]').click();
  await drag(page, [120, 130], [145, 150]);
  await workspaceUpdated(page);
  const before = await workspaceDocument(page, "bindings");
  const field = studio.getByRole("textbox", { name: "New flag name for the door's condition" });
  await field.fill("cellar_open");
  await field.press("Enter");
  const listed = studio.locator("option", { hasText: "cellar_open" });
  await expect(listed).toHaveCount(1);
  await openWorldMap(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(studio).toBeVisible();
  await studio.locator(".studio__stage").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => workspaceDocument(page, "bindings")).toBe(before);
  await expect(listed).toHaveCount(0);
});

test("drawing cannot resubmit a door edit over a newer pending LOGIC draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const studio = await picture(page);
  const source = "// Newer pending room text.\nreturn;\nunknown.opcode();";
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  await studio.locator('button[data-tool="door"]').click();
  const from = await cell(page, 120, 130),
    to = await cell(page, 145, 150);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
  await workspaceSaved(page);
  const logicEditor = await openWorkspaceLogic(page);
  // WebKit needs Monaco's rendered surface to own the keyboard before selection.
  await logicEditor.locator(".view-lines").click();
  // Monaco follows the user agent; Linux WebKit identifies as Macintosh.
  const mac = await page.evaluate(() => /Macintosh|Mac OS X/i.test(navigator.userAgent));
  await page.keyboard.press(mac ? "Meta+a" : "Control+a");
  await expect(
    page
      .getByTestId("workspace-logic-editor")
      .filter({ visible: true })
      .locator(".selected-text")
      .first(),
  ).toBeVisible();
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(source);
  await page.keyboard.press("Escape");
  await page.getByTestId("part-room:1:picture:1").click();
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Visual", exact: true })
    .click();
  await studio.locator('button[data-tool="line"]').click();
  for (const [x, y] of [
    [40, 110],
    [60, 115],
  ]) {
    const p = await cell(page, x!, y!);
    await page.mouse.click(p.x, p.y);
  }
  await page.getByTestId("studio-path").getByRole("button", { name: "Done", exact: true }).click();
  await workspaceSaved(page);
  expect(await workspaceDocument(page, "logic:1")).toBe(source);
});

// The picture's open line rides the context row, which leaves while Words is open. A first open
// can finish loading the picture editor behind Words; going back to the picture, after that or
// after any visit to Words, still shows the line in the row and keeps the workspace working.
test("an open line shows in the context row after the picture loads behind Words and after a Words visit", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  // Hold the picture editor's code until Words is open, as a slow first load does.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/PictureStudio\.vue/, async (route) => {
    await held;
    await route.continue();
  });
  await enterCreateMode(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await page.getByTestId("part-words").click();
  await expect(page.getByTestId("workspace-context")).toHaveCount(0);
  release();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toHaveCount(1);
  await page.getByTestId("project-tab-picture:1").click();
  await expect(studio).toBeVisible();
  await page.getByTestId("project-tab-words").click();
  await expect(studio).toBeHidden();
  await page.getByTestId("project-tab-picture:1").click();
  await expect(studio).toBeVisible();
  await studio.locator('button[data-tool="line"]').click();
  await clickPoints(studio, LINE);
  const path = page.getByTestId("workspace-context").getByTestId("studio-path");
  await expect(path).toBeVisible();
  await expect(path).toContainText("Line · 3 points");
  expect(errors).toEqual([]);
});
