import type { Locator, Page } from "@playwright/test";
import { expect, reviewShot, test } from "./test.ts";
import {
  isolateStorage,
  openGameOptions,
  openWorkspaceAgent,
  savePlayProgress,
  surfaceBox,
  textHook,
  waitForRoom,
} from "./engineProbe.ts";
import { focusWorkspaceGame, focusWorkspaceLogic } from "./workspaceShared.ts";

/**
 * With a part open beside the game, the parts list stands under the game and the editor has the
 * rest of the window (docs/create.md).
 */
async function starter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Beside proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await expect(page.getByTestId("parts-list")).toBeVisible();
}

const parts = (page: Page) => page.getByTestId("parts-list");
const editor = (page: Page) => page.getByTestId("workspace-editor");
const bar = (page: Page) => page.getByTestId("workspace-game-bar");

async function box(locator: Locator) {
  const { x, y, width, height } = (await locator.boundingBox())!;
  return { x, y, right: x + width, bottom: y + height, width, height };
}

/** The bar stands right under the game, whose picture takes the size of its place a frame later. */
async function expectBarUnderGame(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const game = await surfaceBox(page);
      return Math.abs((await box(bar(page))).y - (game.y + game.height));
    })
    .toBeLessThanOrEqual(2);
}

/** The list fills the room under the game and its bar; the editor fills the rest of the window. */
async function expectListUnderGame(page: Page): Promise<void> {
  await expectBarUnderGame(page);
  const game = await surfaceBox(page);
  const line = await box(bar(page));
  const list = await box(parts(page));
  const edit = await box(editor(page));
  const window = page.viewportSize()!;
  expect(list.y).toBeGreaterThanOrEqual(line.bottom - 1);
  expect(list.x).toBe(0);
  expect(Math.abs(list.width - game.width)).toBeLessThanOrEqual(2);
  expect(list.bottom).toBeCloseTo(window.height, 0);
  expect(edit.x).toBeGreaterThanOrEqual(list.right);
  expect(edit.x - list.right).toBeLessThanOrEqual(6);
  expect(edit.y).toBeLessThanOrEqual(game.y);
}

/** The first row of the list in sight, and how far it stands from the list's top. */
const firstRow = (page: Page) =>
  parts(page).evaluate((list) => {
    const top = list.getBoundingClientRect().top;
    const row = [...list.querySelectorAll<HTMLElement>("[data-part-row]")].find(
      (row) => row.getBoundingClientRect().top >= top,
    )!;
    return { id: row.dataset["testid"], y: Math.round(row.getBoundingClientRect().top - top) };
  });

for (const [width, height, game, edit] of [
  // The game has 38% of what the 180 or 252 px list and the 5 px splitter leave.
  [1280, 720, 416, 859],
  [1440, 900, 449, 985],
] as const)
  test(`the parts list stands under the game while a part is open at ${width}×${height} @webkit-desktop`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await starter(page);
    // With no part open the list stands beside the game.
    expect((await box(parts(page))).right).toBeLessThanOrEqual((await surfaceBox(page)).x + 1);
    await parts(page).evaluate((list) => list.setAttribute("data-same", ""));

    await page.getByTestId("part-room:1:picture:1").click();
    await expect(editor(page)).toBeVisible();
    await expect.poll(async () => (await surfaceBox(page)).width).toBe(game);
    expect((await surfaceBox(page)).x).toBeLessThan(1);
    await expectListUnderGame(page);
    expect(Math.round((await box(editor(page))).width)).toBe(edit);
    await expect(bar(page).getByTestId("workspace-game-keys")).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".parts-list[data-same]")).toHaveCount(1);
    await expect(page.locator(".parts-list")).toHaveCount(1);
    await reviewShot(page, `beside-${width}`);

    await page.getByTestId("project-tab-close-picture:1").click();
    await expect(editor(page)).toBeHidden();
    await expect
      .poll(async () => (await box(parts(page))).right - (await surfaceBox(page)).x)
      .toBeLessThanOrEqual(1);
  });

test("the game's bar names the room whole beside a part and the Agent on a laptop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  // A visit offers the way back to a game that was played.
  await savePlayProgress(page);
  await parts(page).getByRole("button", { name: "Add a room", exact: true }).click();
  await page.getByTestId("room-rename-input").fill("Garden");
  await page.getByTestId("room-rename-input").press("Enter");
  const play = page.getByTestId("workspace-update");
  for (const [part, name, room] of [
    ["room:2:picture:2", "Garden", 2],
    ["room:1:picture:1", "Meadow", 1],
    ["room:2:picture:2", "Garden", 2],
  ] as const) {
    await page.getByTestId(`part-${part}`).click();
    await expect(play).toHaveAccessibleName(new RegExp(name));
    await play.click();
    await expect.poll(async () => (await textHook(page)).room).toBe(room);
  }
  await openWorkspaceAgent(page);
  await expect(bar(page).getByRole("button", { name: "Back to Meadow" })).toBeVisible();
  const room = bar(page).getByTestId("workspace-room");
  await expect(room).toHaveText("Garden · Room 2");
  expect(await room.evaluate((text) => text.scrollWidth - text.clientWidth)).toBe(0);
  await expect(bar(page).getByTestId("workspace-game-keys")).toBeInViewport({ ratio: 1 });
  // Two rows: the room with the way back, then the keys.
  expect((await box(bar(page))).height).toBeLessThanOrEqual(68);
  await reviewShot(page, "beside-agent-visit-1280");
});

test("the SOUND bar takes one row beside the game on a laptop", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await page.getByTestId("part-sound:1").click();
  const play = await box(page.getByTestId("sound-play"));
  const about = page.getByTestId("workspace-sound").locator(".sound-row--main .ui-explain");
  expect((await box(about)).y).toBeLessThan(play.bottom);
  await reviewShot(page, "beside-sound-1280");
});

test("the list keeps its place, its folds and the open part wherever it stands", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await page.getByTestId("parts-toggle-pictures").click();
  await parts(page).evaluate((list) => (list.scrollTop = 120));
  // The chosen part stays in sight in the shorter list under the game.
  await page.getByTestId("part-sound:255").click();
  await expect(editor(page)).toBeVisible();
  await expect(page.getByTestId("part-sound:255")).toBeInViewport({ ratio: 0.99 });
  await expect(page.getByTestId("parts-toggle-pictures")).toHaveAttribute("aria-expanded", "false");

  await parts(page).evaluate((list) => (list.scrollTop = 90));
  const under = await firstRow(page);
  const same = async () => {
    await expect(parts(page)).toBeVisible();
    await expect.poll(() => firstRow(page)).toEqual(under);
    await expect(page.getByTestId("part-sound:255")).toHaveClass(/part--selected/);
    await expectListUnderGame(page);
  };
  await page.getByTestId("workspace-focus").click();
  await expect(parts(page)).toBeHidden();
  await page.getByTestId("workspace-show-game").click();
  await same();
  await page.getByTestId("workspace-parts").click();
  await expect(parts(page)).toBeHidden();
  await page.getByTestId("workspace-parts").click();
  await same();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(parts(page)).toBeHidden();
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await same();
  // Closing the last part puts the list back beside the game, at the same row.
  await page.getByTestId("project-tab-close-sound:255").click();
  await expect(editor(page)).toBeHidden();
  await expect.poll(async () => (await firstRow(page)).id).toBe(under.id);
});

test("folding the list leaves the game, its bar and the editor where they stand", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await page.getByTestId("part-room:1:logic").click();
  await focusWorkspaceLogic(page);
  await expect.poll(async () => (await surfaceBox(page)).width).toBe(416);
  const places = async () => [
    await surfaceBox(page),
    await box(bar(page)),
    await box(editor(page)),
  ];
  const before = await places();
  // Every size the running game takes from here on.
  await page.locator(".game-surface:visible").evaluate((surface) => {
    const sizes: number[] = [];
    Object.assign(window, { gameSizes: sizes });
    new ResizeObserver(([entry]) => sizes.push(Math.round(entry!.contentRect.width))).observe(
      surface,
    );
  });
  const editing = () => editor(page).evaluate((node) => node.contains(document.activeElement));
  for (let press = 0; press < 2; press++) {
    await page.keyboard.press("ControlOrMeta+b");
    await expect(parts(page)).toBeHidden();
    expect(await places()).toEqual(before);
    expect(await editing()).toBe(true);
    await page.keyboard.press("ControlOrMeta+b");
    await expect(parts(page)).toBeVisible();
    expect(await places()).toEqual(before);
    expect(await editing()).toBe(true);
  }
  expect(
    await page.evaluate(() => (window as unknown as { gameSizes: number[] }).gameSizes),
  ).toEqual([416]);
  // The game keeps the keyboard too, and runs on.
  await focusWorkspaceGame(page);
  const { cycle } = await textHook(page);
  await page.keyboard.press("ControlOrMeta+b");
  await expect(parts(page)).toBeHidden();
  await expect(page.locator("#game-command")).toBeFocused();
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
});

test("an open Agent, History and the Inspector leave the list under the game", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await openWorkspaceAgent(page);
  await expect(parts(page)).toBeVisible();
  // The Agent takes its own width; the game has 38% of the rest.
  await expectListUnderGame(page);
  const agent = await box(page.getByTestId("workspace-agent-panel"));
  expect((await box(editor(page))).right).toBeLessThanOrEqual(agent.x + 1);
  await reviewShot(page, "beside-agent-1280");
  await page.getByTestId("workspace-parts").click();
  await expect(parts(page)).toBeHidden();
  await page.getByTestId("workspace-parts").click();
  await expect(parts(page)).toBeVisible();
  // With no part open the game needs the width: the list folds until the Agent closes.
  await page.getByTestId("project-tab-close-picture:1").click();
  await expect(parts(page)).toBeHidden();
  await page
    .getByTestId("workspace-agent-panel")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await expect(parts(page)).toBeVisible();
  await page.getByTestId("part-room:1:picture:1").click();
  await page.getByTestId("workspace-more").click();
  await page.getByTestId("workspace-more-history").click();
  await expect(page.getByTestId("workspace-history")).toBeVisible();
  await expectListUnderGame(page);
  await reviewShot(page, "beside-history-1280");
  await page
    .getByTestId("workspace-history")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("settings-advanced").click();
  await page.getByTestId("settings-inspect").click();
  await expect(page.getByTestId("inspect-panel")).toBeVisible();
  await expectListUnderGame(page);
  await reviewShot(page, "beside-inspector-1280");
});

test("the splitter follows the pointer, at most once a frame, and the game is sized at the end @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect.poll(async () => (await surfaceBox(page)).width).toBe(416);
  const splitter = page.getByRole("separator", { name: "Editor width" });
  const start = await box(splitter);
  const gameWidth = () =>
    page
      .locator(".play-area")
      .evaluate((area: HTMLElement) => area.style.getPropertyValue("--game-width"));
  // How often the frame's style is written between two animation frames.
  await page.locator(".shell-body").evaluate((frame) => {
    const drag = { writes: 0, most: 0 };
    Object.assign(window, { drag });
    new MutationObserver((records) => (drag.writes += records.length)).observe(frame, {
      attributeFilter: ["style"],
    });
    const tick = () => {
      drag.most = Math.max(drag.most, drag.writes);
      drag.writes = 0;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(start.x + 2, start.y + 300);
  await page.mouse.down();
  await page.mouse.move(start.x + 122, start.y + 300, { steps: 40 });
  await expect
    .poll(async () => Math.abs((await box(splitter)).x - (start.x + 120)))
    .toBeLessThan(4);
  expect(await gameWidth()).toBe("416px");
  // One write for the game's share and one for the editor's. The last frame is counted when the
  // next one begins.
  expect(
    await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          requestAnimationFrame(() =>
            resolve((window as unknown as { drag: { most: number } }).drag.most),
          );
        }),
    ),
  ).toBe(2);
  await page.mouse.up();
  await expect.poll(async () => (await surfaceBox(page)).width).toBeGreaterThan(530);
  expect((await surfaceBox(page)).width).toBeLessThan(540);
  await expectListUnderGame(page);
  // A game wide enough to reach the bottom leaves the list its rows.
  await page.mouse.move(start.x + 122, start.y + 300);
  await page.mouse.down();
  await page.mouse.move(1200, start.y + 300, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => (await box(parts(page))).height).toBeGreaterThanOrEqual(199);
  await expect(bar(page)).toBeInViewport({ ratio: 1 });
});

test.describe("on a tablet", () => {
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true });

  test("the editor stands beside the game sideways and under it upright", async ({ page }) => {
    await starter(page);
    await page.getByTestId("part-room:1:picture:1").click();
    await expect(editor(page)).toBeVisible();
    await expect.poll(async () => (await box(editor(page))).x).toBeGreaterThan(300);
    await expectListUnderKeys(page);
    await reviewShot(page, "beside-tablet-1180");
    // Opened Keys use the list's room, not the game's.
    const { width } = await surfaceBox(page);
    const extra = page.getByTestId("touch-controls").getByText("Keys", { exact: true });
    await extra.click();
    await expect
      .poll(async () => (await box(page.getByTestId("touch-controls"))).height)
      .toBeGreaterThan(400);
    expect((await surfaceBox(page)).width).toBeCloseTo(width, 0);
    await reviewShot(page, "beside-tablet-keys-1180");
    await extra.click();

    await page.setViewportSize({ width: 820, height: 1180 });
    await expect
      .poll(
        async () => (await box(editor(page))).y - (await box(page.locator(".play-area"))).bottom,
      )
      .toBeGreaterThanOrEqual(0);
    expect((await box(parts(page))).right).toBeLessThanOrEqual((await box(editor(page))).x + 1);

    await page.setViewportSize({ width: 1180, height: 820 });
    await expect.poll(async () => (await box(editor(page))).x).toBeGreaterThan(300);
    await expectListUnderKeys(page);
  });
});

/** Game, its bar, the touch keys whole, then the list. */
async function expectListUnderKeys(page: Page): Promise<void> {
  await expectBarUnderGame(page);
  const line = await box(bar(page));
  const keys = page.getByTestId("touch-controls");
  const pad = await box(keys);
  expect(pad.y).toBeGreaterThanOrEqual(line.bottom - 1);
  for (const key of await keys.locator(".touch-main button, summary").all()) {
    const place = await box(key);
    expect(place.y).toBeGreaterThanOrEqual(pad.y);
    expect(place.bottom).toBeLessThanOrEqual(pad.bottom);
  }
  const list = await box(parts(page));
  expect(list.y).toBeGreaterThanOrEqual(pad.bottom - 1);
  expect(list.height).toBeGreaterThanOrEqual(88);
}
