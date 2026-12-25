import { test, expect } from "./test.ts";
import { start, open, viewsSlider } from "./pictureWorkspaceShared.ts";
import {
  enterCreateMode,
  textHook,
  waitForRoom,
  workspaceUpdated,
  workspaceSaved,
  editFromCard,
  savedGameCard,
} from "./engineProbe.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { workspaceDocument, runningWorkspaceDocument } from "./workspaceShared.ts";
import type { Locator } from "@playwright/test";

/** The Visual canvas's colour at logical cell x, y: what the editor shows there. */
function artPixel(studio: Locator, x: number, y: number): Promise<number[]> {
  return studio.locator('[data-layer="visual"] canvas').evaluate(
    (element, [x, y]) => {
      const canvas = element as HTMLCanvasElement;
      const at = (n: number, size: number, of: number) => Math.floor((size * (n + 0.5)) / of);
      return [
        ...canvas
          .getContext("2d")!
          .getImageData(at(x!, canvas.width, 160), at(y!, canvas.height, 168), 1, 1)
          .data.slice(0, 3),
      ];
    },
    [x, y],
  );
}

test("Views are static at 0, 50 and 100; dragging drafts LOGIC and Update places it @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await open(page, "part-room:8:picture:8");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  const slider = await viewsSlider(studio);
  await expect(studio.getByTestId("room-views")).toHaveCount(0);
  const initial = await runningWorkspaceDocument(page, "logic:8");
  const initialPicture = await runningWorkspaceDocument(page, "picture:8");
  const history = await page.evaluate(
    () =>
      (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
        .getSession()
        .history.capture().commits.length,
  );
  for (const value of [50, 100]) {
    await slider.evaluate((el, value) => {
      (el as HTMLInputElement).value = String(value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    const layer = studio.getByTestId("room-views");
    await expect(layer).toBeVisible();
    await expect(layer).toHaveCSS("opacity", String(value / 100));
    await page.screenshot({
      path: test.info().outputPath(`views-${value}.png`),
      animations: "disabled",
    });
  }
  const figure = studio.locator('[data-object="0"]');
  await expect(figure).toBeVisible();
  await expect(figure).toHaveAttribute("data-x", "60");
  await expect(figure).toHaveAttribute("data-y", "140");
  const pane = (await studio.locator('.studio-pane[data-layer="visual"]').boundingBox())!;
  // Grip the centre of a cell inside the figure, in whole pixels: WebKit drops
  // a pointer's fraction, which at a zoom below 100% can land in the next cell.
  const px = (col: number) => Math.round(pane.x + ((col + 0.5) * pane.width) / 160);
  const py = (row: number) => Math.round(pane.y + ((row + 0.5) * pane.height) / 168);
  await page.mouse.move(px(60), py(138));
  await page.mouse.down();
  await page.mouse.move(px(74), py(135), { steps: 4 });
  await page.mouse.up();
  const preview = page.getByTestId("placement-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toHaveText("LOGIC 8 · position(o0, 60, 140) → (74, 137)");
  await page.screenshot({
    path: test.info().outputPath("placement-draft.png"),
    animations: "disabled",
  });
  await expect(
    page.getByRole("tab", { name: /LOGIC 8/ }).getByLabel("Pending change"),
  ).toBeVisible();
  expect(await runningWorkspaceDocument(page, "logic:8")).toBe(initial);
  expect(await workspaceDocument(page, "logic:8")).toContain("position(o0,74,137)");
  await open(page, "part-room:1:picture:1");
  await expect(page.getByTestId("placement-preview")).toBeHidden();
  await open(page, "part-room:8:picture:8");
  await expect(preview).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .drafts()
      .stage([{ key: "picture:8", content: "vis 5\nfill 0,0\nend\n" }]),
  );
  // The staged picture is the picture on the canvas, unmarked; its tab says it waits for Update.
  await expect.poll(() => artPixel(studio, 80, 84)).toEqual([170, 0, 170]);
  await expect(
    page.getByRole("tab", { name: /PICTURE 8/ }).getByLabel("Pending change"),
  ).toBeVisible();
  await workspaceUpdated(page);
  await expect
    .poll(async () => {
      const s = await textHook(page);
      return [s.egoX, s.egoY];
    })
    .toEqual([74, 137]);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
          .getSession()
          .history.capture().commits.length,
    ),
  ).toBe(history + 1);
  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:8")).toBe(initial);
  await expect.poll(() => runningWorkspaceDocument(page, "picture:8")).toBe(initialPicture);
  await expect.poll(() => artPixel(studio, 80, 84)).not.toEqual([170, 0, 170]);
  await workspaceSaved(page);
  await page.goto("/");
  await editFromCard(page, savedGameCard(page, "My adventure"));
  const latest = page.getByRole("button", { name: "Start latest", exact: true });
  const heading = page.getByRole("heading", { name: "My adventure", exact: true, level: 1 });
  await expect(heading.or(latest)).toBeVisible();
  if (await latest.isVisible()) await latest.click();
  await expect(heading).toBeVisible();
  await open(page, "part-room:8:picture:8");
  await expect(await viewsSlider(page.getByTestId("picture-studio"))).toHaveValue("100");
});

test("computed placements move a preview, and game motion never paints the picture @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await page.evaluate(async () => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    // Ego walks slowly (step.time 8, about 45 s to arrive) so it is still moving when the test
    // samples it on a slow page; a walk that had already ended would show no game motion.
    await session.update([
      {
        key: "logic:8",
        content:
          "if(isset(f5)){assignn(v100,8);load.pic(v100);draw.pic(v100);show.pic();animate.obj(o0);set.view(o0,8);assignn(v20,60);assignn(v21,140);position.v(o0,v20,v21);draw(o0);program.control();assignn(v22,8);step.time(o0,v22);move.obj(o0,120,140,1,f180);accept.input();}return;",
      },
    ]);
  });
  await open(page, "part-room:8:picture:8");
  await expect(page.getByTestId("workspace-update")).toBeVisible();
  await page.getByTestId("workspace-update").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  const canvas = studio.locator('.studio-pane[data-layer="visual"] canvas');
  await expect(canvas).toBeVisible();
  const pixels = await canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    return {
      width: c.width,
      height: c.height,
      rgba: Array.from(c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data),
    };
  });
  expect(pixels.width / pixels.height).toBeCloseTo(320 / 168, 1);
  expect(new Set(pixels.rgba.filter((_, index) => index % 4 === 0))).toEqual(new Set([0]));
  expect(new Set(pixels.rgba.filter((_, index) => index % 4 === 1 || index % 4 === 2))).toEqual(
    new Set([170]),
  );
  expect(new Set(pixels.rgba.filter((_, index) => index % 4 === 3))).toEqual(new Set([255]));
  const shot = await canvas.screenshot();
  const before = await textHook(page);
  await expect.poll(async () => (await textHook(page)).egoX).not.toBe(before.egoX);
  expect(await canvas.screenshot()).toEqual(shot);
  const slider = await viewsSlider(studio);
  await slider.evaluate((el) => {
    (el as HTMLInputElement).value = "100";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // A computed spot draws as in the game, moves a preview, never the line.
  const figure = studio.locator('[data-object="0"]');
  await expect(figure).toBeVisible();
  await expect(figure).toHaveClass(/is-preview/);
  await expect(figure).toHaveAttribute("aria-label", /position\.v uses variables/);
  await page.screenshot({
    path: test.info().outputPath("computed-placement.png"),
    animations: "disabled",
  });
  const source = await workspaceDocument(page, "logic:8");
  const pane = (await studio.locator('.studio-pane[data-layer="visual"]').boundingBox())!;
  const px = (col: number) => Math.round(pane.x + ((col + 0.5) * pane.width) / 160);
  const py = Math.round(pane.y + (138.5 * pane.height) / 168);
  await page.mouse.move(px(60), py);
  await page.mouse.down();
  await page.mouse.move(px(70), py, { steps: 4 });
  await page.mouse.up();
  expect(await workspaceDocument(page, "logic:8")).toBe(source);
  await expect(figure).toHaveAttribute("data-x", "70");
  // The Views list shows the preview, with Reset and Copy position.
  await studio
    .getByRole("radiogroup", { name: "Side panel", exact: true })
    .getByRole("radio", { name: "Views", exact: true })
    .click();
  const list = studio.getByTestId("views-panel");
  await expect(list).toBeVisible();
  await expect(list).toContainText("position.v uses variables");
  await expect(list).toContainText("70, 140");
  await list.getByTestId("view-reset").click();
  await expect(figure).toHaveAttribute("data-x", "60");
  await page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .drafts()
      .stage([{ key: "picture:8", content: "vis 4\npri 7\nfill 0,0\nend\n" }]),
  );
  // The staged picture shows as it is, with nothing drawn over it.
  await expect.poll(() => artPixel(studio, 80, 84)).toEqual([170, 0, 0]);
  await expect(studio.locator(".studio-pane__overlay > *")).toHaveCount(0);
});
test("an unfinished bindings draft leaves the picture available", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await open(page, "part-room:8:picture:8");
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  const slider = await viewsSlider(studio);
  await slider.evaluate((el) => {
    (el as HTMLInputElement).value = "100";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(studio.locator('[data-object="0"]')).toBeVisible();
  await page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .drafts()
      .stage([{ key: "bindings", content: "{" }]),
  );
  await expect(studio.locator('[data-object="0"]')).toHaveCount(0);
  await expect(studio.locator("canvas")).toBeVisible();
  const cycle = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
});

for (const size of [
  { width: 1063, height: 815 },
  { width: 390, height: 844 },
]) {
  test(`Views stay available in every picture lens at ${size.width}${size.width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await start(page);
    await open(page, "part-room:8:picture:8");
    const studio = page.getByTestId("picture-studio").filter({ visible: true });
    await expect(studio).toBeVisible();
    const slider = await viewsSlider(studio);
    await slider.evaluate((el) => {
      (el as HTMLInputElement).value = "100";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const lens of ["Visual", "Priority"]) {
      await studio
        .getByRole("radiogroup", { name: "Lens", exact: true })
        .getByRole("radio", { name: lens, exact: true })
        .click();
      await page.screenshot({
        path: test.info().outputPath(`views-${lens.toLowerCase()}-${size.width}.png`),
        animations: "disabled",
      });
      const figure = studio.locator('[data-object="0"]');
      await expect.soft(figure).toBeVisible();
      await expect.soft(figure).toHaveAttribute("data-x", "60");
      await expect.soft(figure).toHaveAttribute("data-y", "140");
    }
  });
}

test("in Focus, the way back to the game sits in the bar with the tabs", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await open(page, "part-room:1:picture:1");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  const bar = page.getByTestId("workspace-editor").locator(".workspace-editor__header");
  const before = (await bar.boundingBox())!;
  await page.getByTestId("workspace-focus").click();
  const show = page.getByTestId("workspace-show-game");
  await expect(show).toHaveText("Game · Room 1 · Show");
  // The bar holds it at the bar's own height, so it lies over no part of the editor.
  const after = (await bar.boundingBox())!;
  const chip = (await show.boundingBox())!;
  expect(after.height).toBe(before.height);
  expect(chip.y).toBeGreaterThanOrEqual(after.y);
  expect(chip.y + chip.height).toBeLessThanOrEqual(after.y + after.height);
  await page.screenshot({ path: test.info().outputPath("focus-1280.png"), animations: "disabled" });
  await show.click();
  await expect(page.locator(".play-area")).toBeVisible();
});

test("a PICTURE opens as the creator last chose for one, beside the game or in Focus, until the game closes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  const focus = page.getByTestId("workspace-focus");
  const game = page.locator(".play-area");
  const tab = (name: RegExp) =>
    page.getByRole("tablist", { name: "Open documents" }).getByRole("tab", { name });
  await open(page, "part-room:1:logic");
  await open(page, "part-room:1:picture:1");
  await expect(focus).toHaveAttribute("aria-pressed", "false");
  await expect(game).toBeVisible();
  await focus.click();
  await expect(game).toBeHidden();
  // LOGIC and a VIEW keep the game beside them.
  await tab(/LOGIC 1/).click();
  await expect(game).toBeVisible();
  await open(page, "part-view:0");
  await expect(focus).toHaveAttribute("aria-pressed", "false");
  await open(page, "part-picture:9");
  await expect(focus).toHaveAttribute("aria-pressed", "true");
  await expect(game).toBeHidden();
  // Leaving Focus is a choice too.
  await focus.click();
  await expect(game).toBeVisible();
  await tab(/LOGIC 1/).click();
  await tab(/PICTURE 1/).click();
  await expect(focus).toHaveAttribute("aria-pressed", "false");
  await focus.click();
  await expect(game).toBeHidden();
  await page.getByTestId("btn-exit").click();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.phase)).toBe("idle");
  await page
    .getByRole("button", { name: /^Continue / })
    .first()
    .click();
  await waitForRoom(page, 1);
  await enterCreateMode(page);
  await open(page, "part-room:1:picture:1");
  await expect(page.getByTestId("picture-studio").filter({ visible: true })).toBeVisible();
  await expect(focus).toHaveAttribute("aria-pressed", "false");
  await expect(game).toBeVisible();
});

for (const size of [
  { width: 1063, height: 815 },
  { width: 390, height: 844 },
]) {
  test(`picture storyboard ${size.width}${size.width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await start(page);
    await open(page, "part-room:1:picture:1");
    const studio = page.getByTestId("picture-studio").filter({ visible: true });
    await expect(studio).toBeVisible();
    const take = async (name: string) => {
      await page.screenshot({
        path: test.info().outputPath(`${name}.png`),
        animations: "disabled",
      });
    };
    await take("picture");
    if (size.width > 600) {
      // Stacked is the default: the toggle turns Side by side on.
      const layout = page.getByTestId("workspace-layout");
      await expect(layout).toBeVisible();
      if ((await layout.getAttribute("aria-pressed")) === "true") await layout.click();
      await take("stacked");
      const frame = page.getByTestId("workspace-editor");
      await expect(frame).toBeVisible();
      const picture = (await frame.boundingBox())!;
      const game = (await page.locator(".play-area").boundingBox())!;
      expect(picture.y).toBeGreaterThan(game.y);
      expect(picture.width).toBeCloseTo(game.width, 0);
      const side = studio.locator(".studio__side");
      const items = side.locator(".item-list");
      await expect(items).toBeVisible();
      const sidebar = (await side.boundingBox())!;
      const list = (await items.boundingBox())!;
      expect(list.y + list.height).toBeLessThanOrEqual(sidebar.y + sidebar.height);
      const firstItem = items.locator('[role="treeitem"]').first();
      await expect(firstItem).toBeVisible();
      const first = (await firstItem.boundingBox())!;
      const rows = (await items.getByRole("tree").boundingBox())!;
      expect(rows.height).toBeGreaterThanOrEqual(first.height);
      expect(first.y + first.height).toBeLessThanOrEqual(rows.y + rows.height);
      await page.getByTestId("workspace-focus").click();
      await expect(page.getByTestId("workspace-show-game")).toBeVisible();
      await expect(page.getByTestId("workspace-show-game")).toHaveText("Game · Room 1 · Show");
      await expect(page.locator(".play-area")).toBeHidden();
      await take("focus");
      await page.getByTestId("workspace-focus").click();
      await expect(page.locator(".play-area")).toBeVisible();
      await expect(page.getByTestId("workspace-layout")).toHaveAttribute("aria-pressed", "false");
    } else {
      await page.getByRole("button", { name: "Game", exact: true }).click();
      await expect(page.locator(".play-area")).toBeVisible();
      await take("playtest");
      await page.getByRole("button", { name: "Edit", exact: true }).click();
    }
    await open(page, "part-picture:9");
    await expect(page.getByTestId("workspace-unused")).toBeVisible();
    await take("unused");
  });
}

test("Undo takes back a room that a computed jump may reach, after the latest draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await page.evaluate(async () => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    await session.update([
      { key: "logic:99", content: 'get.num("Room",v20);new.room.v(v20);return;' },
    ]);
  });
  const before = await textHook(page);
  await open(page, "part-picture:9");
  await expect(page.getByTestId("workspace-unused")).toBeVisible();
  await expect(page.locator(".play-area:visible")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  expect((await textHook(page)).room).toBe(before.room);
  await page.getByRole("button", { name: "Make it a room", exact: true }).click();
  await workspaceUpdated(page);
  await open(page, "part-room:2:picture:9");
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await page.getByTestId("workspace-undo").click();
  await workspaceSaved(page);
  await expect(page.getByTestId("part-room:2:picture:9")).toBeHidden();
  await expect(page.getByRole("dialog")).toBeHidden();
  // The game stays in the room it runs until the creator restarts it.
  expect((await textHook(page)).room).toBe(2);
  await page.screenshot({
    path: test.info().outputPath("room-taken-back.png"),
    animations: "disabled",
  });
  await open(page, "part-room:1:logic");
  await expect(page.getByTestId("workspace-update")).toBeVisible();
  await page.getByTestId("workspace-update").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceSaved(page);
  await expect(page.getByTestId("workspace-update")).toBeEnabled();
  await open(page, "part-picture:9");
  await expect(page.getByTestId("workspace-unused")).toBeVisible();
  expect(
    await page.evaluate(() =>
      (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
        .getSession()
        .model.capture()
        .read("logic:2"),
    ),
  ).toBeUndefined();
  await page.getByTestId("workspace-redo").click();
  await open(page, "part-room:2:picture:9");
  await page.getByTestId("workspace-update").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await page.getByTestId("btn-world-map").click();
  const map = page.getByTestId("world-map");
  await expect(map).toBeVisible();
  await expect(map.getByTestId("map-runtime-exits")).toBeVisible();
  await expect(map.getByTestId("map-runtime-exits")).toContainText(
    "A computed room jump can reach a missing room.",
  );
  await page.keyboard.press("Escape");
  await page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .drafts()
      .stage([{ key: "logic:99", content: "new.room(2);return;" }]),
  );
  await page.getByTestId("workspace-undo").click();
  const source = await page.evaluate(
    () =>
      (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
        .getSession()
        .workingSnapshot()
        .read("logic:99")?.content,
  );
  expect(source).toBe('get.num("Room",v20);new.room.v(v20);return;');
  await page.getByTestId("workspace-undo").click();
  await workspaceSaved(page);
  await expect(page.getByTestId("part-room:2:picture:9")).toBeHidden();
});

for (const size of [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
])
  test(`after coming back Undo takes back the picture that waits, not finished work ${size.width}${size.tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await start(page);
    await page.evaluate(async () => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      await session.update([{ key: "notes", content: "Plain shirt" }]);
      await session.update([{ key: "notes", content: "Red shirt" }]);
      session.drafts().stage([{ key: "picture:9", content: "vis 1\nfill 0,0\nend\n" }]);
    });
    await expect(page.getByTestId("workspace-pending")).toBeAttached();
    await expect(page.getByTestId("workspace-saved")).toContainText("Draft saved");

    await page.reload();
    await waitForRoom(page, 1, { coldBoot: true });
    await workspaceSaved(page);
    await open(page, "part-picture:9");
    const studio = page.getByTestId("picture-studio").filter({ visible: true });
    await expect.poll(() => artPixel(studio, 80, 84)).toEqual([0, 0, 170]);
    const undo = page.getByTestId("workspace-undo");
    await undo.click();
    await expect.poll(() => artPixel(studio, 80, 84)).toEqual([170, 0, 170]);
    expect(await workspaceDocument(page, "notes")).toBe("Red shirt");
    await page.screenshot({
      path: test.info().outputPath(`picture-taken-back-${size.width}.png`),
      animations: "disabled",
    });

    // Nothing waits any more, so the next step is the last update.
    await undo.click();
    await expect.poll(() => workspaceDocument(page, "notes")).toBe("Plain shirt");
    const redo = page.getByTestId("workspace-redo");
    await redo.click();
    await expect.poll(() => workspaceDocument(page, "notes")).toBe("Red shirt");
    await expect.poll(() => artPixel(studio, 80, 84)).toEqual([170, 0, 170]);
    await redo.click();
    await expect.poll(() => artPixel(studio, 80, 84)).toEqual([0, 0, 170]);
  });

test("picture-only editor sits beside the game with a Views slider", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await open(page, "part-room:1:picture:1");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  await expect(studio.locator(".play-area")).toHaveCount(0);
  await expect(studio).not.toHaveClass(/is-live-game/);
  await expect(page.locator(".play-area:visible")).toBeVisible();
  const slider = await viewsSlider(studio);
  await expect(slider).toHaveValue("0");
});

test("the picture fits its 1063px side panel @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  await start(page);
  await open(page, "part-room:1:picture:1");
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  const canvas = studio.locator('.studio-pane[data-layer="visual"]');
  await expect(canvas).toBeVisible();
  expect((await canvas.boundingBox())!.width).toBeLessThanOrEqual(
    (await studio.locator(".studio__frame").boundingBox())!.width,
  );
  const frame = (await page.getByTestId("workspace-editor").boundingBox())!;
  const tabs = page.getByTestId("project-studio-tabs");
  await expect(tabs).toBeVisible();
  const tab = tabs.getByRole("tab", { name: /PICTURE 1/ });
  await expect(tab).toBeVisible();
  expect((await tab.boundingBox())!.width).toBeLessThanOrEqual((await tabs.boundingBox())!.width);
  const side = studio.locator(".studio__side");
  await expect(side).toBeVisible();
  const edge = (await side.boundingBox())!;
  expect(edge.x + edge.width).toBeLessThanOrEqual(frame.x + frame.width);
  const order = studio.getByRole("button", { name: "Draw order", exact: true });
  await expect(order).toBeVisible();
  const control = (await order.boundingBox())!;
  expect.soft(control.x + control.width).toBeLessThanOrEqual(frame.x + frame.width);
  for (const name of ["Zoom out", "Zoom in", "Zoom to fit"]) {
    // Zoom rides the shared status bar; keep it inside the window.
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect.soft(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  // The one Keys button lives on the workspace tab bar.
  await expect(page.getByTestId("workspace-keys")).toBeVisible();
  const sun = studio.locator('[role="treeitem"][data-row="sun"]');
  await expect(sun).toBeVisible();
  await sun.click();
  const kind = studio.getByRole("radiogroup", { name: "Kind", exact: true });
  await expect(kind).toBeVisible();
  for (const button of await kind.getByRole("radio").all()) {
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect.soft(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
  }
  await studio
    .getByRole("radiogroup", { name: "Lens", exact: true })
    .getByRole("radio", { name: "Priority", exact: true })
    .click();
  const startWalk = studio.locator('[data-role="test-walk"] button').first();
  await expect(startWalk).toBeVisible();
  const startBox = (await startWalk.boundingBox())!;
  expect(startBox.x + startBox.width).toBeLessThanOrEqual(frame.x + frame.width);
});

test("phone Edit and Playtest alternate the picture and game; Update plays @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await start(page);
  await open(page, "part-room:1:picture:1");
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  const play = page.getByRole("button", { name: "Game", exact: true });
  await expect(play).toBeVisible();
  await play.click();
  await expect(page.locator(".play-area")).toBeVisible();
  await expect(page.getByTestId("workspace-editor")).toBeHidden();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByTestId("workspace-editor")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
      .getSession()
      .drafts()
      .stage([{ key: "picture:1", content: "vis 3\nfill 0,0\nend\n" }]);
  });
  await workspaceUpdated(page);
  await expect(page.locator(".play-area")).toBeVisible();
  await expect(page.getByTestId("workspace-editor")).toBeHidden();
});
