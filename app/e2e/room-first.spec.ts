import type { Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import {
  enterCreateMode,
  isolateStorage,
  textHook,
  waitForRoom,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import { clickContextAction, workspaceDocument } from "./workspaceShared.ts";

/** Desktop WebKit runs the 1063 variant and phone WebKit the 390 one; other widths run in Chromium only. */
const suites = (width: number) =>
  width === 390 ? " @phone" : width === 1063 ? " @webkit-desktop" : "";

/** The room-first journey: a blank game grows rooms, names and a door with no forms. */
async function blankGame(page: Page, title: string): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(title);
  await page.getByTestId("local-create-kind-blank").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(
    page.locator(".screen").getByText("Nothing to play yet.", { exact: true }),
  ).toBeVisible();
}

/** On a phone the list of parts goes once a new room has its name: open it to read the row. */
async function reopenParts(page: Page): Promise<void> {
  if (page.viewportSize()!.width > 600) return;
  await expect(page.getByTestId("parts-list")).toBeHidden();
  await page.getByTestId("workspace-parts").click();
}

async function firstRoom(page: Page, name: string): Promise<void> {
  await page.getByTestId("empty-add-room").click();
  const rename = page.getByTestId("room-rename-input");
  await expect(rename).toBeVisible();
  await expect(rename).toHaveValue("Room 1");
  // Focusing selects the name, so typing replaces it.
  await rename.focus();
  await expect
    .poll(() =>
      rename.evaluate((el) => [
        (el as HTMLInputElement).selectionStart,
        (el as HTMLInputElement).selectionEnd,
      ]),
    )
    .toEqual([0, 6]);
  await rename.fill(name);
  await rename.press("Enter");
  await reopenParts(page);
  await expect(page.getByTestId("part-room:1")).toBeVisible();
  await expect(page.getByTestId("part-room:1")).toContainText(name);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
}

test.describe("touch room naming", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [
    [1063, 815],
    [390, 844],
  ] as const) {
    test(`opening a room picture keeps the name selected at ${width}${suites(width)}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await blankGame(page, "Typing room names");
      await page.getByTestId("empty-add-room").click();
      const rename = page.getByTestId("room-rename-input");
      await expect(rename).toBeVisible();
      await expect(page.getByTestId("picture-studio")).toBeVisible();
      await expect(rename).toBeFocused();
      expect(
        await rename.evaluate((input) => [
          (input as HTMLInputElement).selectionStart,
          (input as HTMLInputElement).selectionEnd,
        ]),
      ).toEqual([0, 6]);
      await page.keyboard.type("Meadow");
      await expect(rename).toBeFocused();
      await expect(rename).toHaveValue("Meadow");
      await page.keyboard.press("Enter");
      await reopenParts(page);
      const room = page.getByTestId("part-room:1");
      await expect(room).toBeVisible();
      await expect(room).toContainText("Meadow");
      // Esc keeps the fresh room's default name.
      await page.getByRole("button", { name: "Add a room", exact: true }).click();
      await expect(rename).toBeVisible();
      await expect(
        page.getByRole("region", { name: "PICTURE: PICTURE 2", exact: true }),
      ).toBeVisible();
      await expect(rename).toBeFocused();
      await page.keyboard.type("Garden");
      await expect(rename).toHaveValue("Garden");
      await page.keyboard.press("Escape");
      const second = page.getByTestId("part-room:2");
      await expect(second).toBeVisible();
      await expect(second).toContainText("Room 2");
      await expect(room).toBeVisible();
      await expect(room).toContainText("Meadow");
    });

    if (width === 390)
      test("a named room shows its picture on a phone, and a part tapped meanwhile opens @phone", async ({
        page,
      }) => {
        await page.setViewportSize({ width, height });
        await blankGame(page, "Room pictures");
        await firstRoom(page, "Meadow");
        const parts = page.getByTestId("parts-list");
        const rename = page.getByTestId("room-rename-input");
        const addRoom = async (name: string) => {
          await parts.getByRole("button", { name: "Add a room", exact: true }).tap();
          await expect(rename).toBeVisible();
          await rename.fill(name);
        };
        await addRoom("Garden");
        await rename.press("Enter");
        await expect(parts).toBeHidden();
        await expect(page.getByTestId("project-tab-picture:2")).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(page.getByTestId("picture-studio").filter({ visible: true })).toBeInViewport();
        await page.getByTestId("workspace-parts").tap();
        await addRoom("Forest");
        await parts.getByTestId("part-room:1:picture:1").tap();
        await expect(parts).toBeHidden();
        await expect(page.getByTestId("project-tab-picture:1")).toHaveAttribute(
          "aria-selected",
          "true",
        );
      });

    test(`leaving a fresh room name commits it before the next edit at ${width}${suites(width)}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await blankGame(page, "Room names");
      await firstRoom(page, "Meadow");
      await workspaceUpdated(page);
      await page.getByRole("button", { name: "Add a room", exact: true }).click();
      const rename = page.getByTestId("room-rename-input");
      await expect(rename).toBeVisible();
      // Opening the editor can move focus before any typing.
      await rename.evaluate((input) => (input as HTMLInputElement).blur());
      await expect(rename).toBeVisible();
      await expect(rename).toHaveValue("Room 2");
      await rename.fill("Garden");
      // Tapping another part closes the keyboard and keeps the name just typed.
      const picture = page.getByTestId("part-room:1:picture:1");
      await expect(picture).toBeVisible();
      await picture.tap();
      const parts = page.getByTestId("parts-list");
      if (width <= 600 && !(await parts.isVisible()))
        await page.getByTestId("workspace-parts").click();
      await expect(parts).toBeVisible();
      await workspaceSaved(page);
      await test.info().attach(`room-name-${width}`, {
        body: await page.screenshot({
          path: test.info().outputPath(`room-name-${width}.png`),
          animations: "disabled",
          scale: "css",
        }),
        contentType: "image/png",
      });
      const world = JSON.parse(await workspaceDocument(page, "world")) as {
        rooms: Record<string, { title: string }>;
      };
      expect(world.rooms["2"]?.title).toBe("Garden");
      const room = page.getByTestId("part-room:2");
      await expect(room).toBeVisible();
      await expect(room).toContainText("Garden");
      await page.getByRole("button", { name: "Add a room", exact: true }).click();
      await expect(rename).toBeVisible();
      await expect(rename).toHaveValue("Room 3");
      await rename.fill("Forest");
      // Finishing an IME word keeps naming open; Enter itself then commits the name.
      await rename.dispatchEvent("keydown", { key: "Enter", isComposing: true });
      await expect(rename).toBeVisible();
      await expect(rename).toHaveValue("Forest");
      await rename.dispatchEvent("keydown", { key: "Enter" });
      await reopenParts(page);
      const third = page.getByTestId("part-room:3");
      await expect(third).toBeVisible();
      await expect(third).toContainText("Forest");
      await expect(room).toBeVisible();
      await expect(room).toContainText("Garden");
      await workspaceUpdated(page);
      await page.reload();
      if (width <= 600 && !(await parts.isVisible()))
        await page.getByTestId("workspace-parts").click();
      await expect(room).toBeVisible();
      await expect(room).toContainText("Garden");
      await expect(third).toBeVisible();
      await expect(third).toContainText("Forest");
    });
  }
});

test.describe(() => {
  // About the GPU stage, so it creates one (e2e/test.ts `gpuStage`).
  test.use({ gpuStage: true });

  test("blank game to Meadow, Room 2, a door drawn on the game and Play Room 2 @webkit-desktop", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await blankGame(page, "Room first");
    await page.screenshot({
      path: test.info().outputPath("1440-blank-stage.png"),
      animations: "disabled",
    });
    await firstRoom(page, "Meadow");
    await page.screenshot({
      path: test.info().outputPath("1440-meadow-named.png"),
      animations: "disabled",
    });
    // Its blank white PICTURE opened at once, filed under the room.
    const studio = page.getByRole("region", { name: "PICTURE: PICTURE 1", exact: true });
    await expect(studio).toBeVisible();
    expect(await workspaceDocument(page, "bindings")).toBe("{}"); // Game state stays empty
    // Draw on the picture.
    await studio.locator('button[data-tool="line"]').click();
    const pane = (await studio.locator(".studio-pane").last().boundingBox())!;
    for (const [x, y] of [
      [30, 120],
      [80, 150],
    ])
      await page.mouse.click(pane.x + (x! * pane.width) / 160, pane.y + (y! * pane.height) / 168);
    // The open line's Done sits in the context row above the picture.
    await page
      .getByTestId("studio-path")
      .getByRole("button", { name: "Done", exact: true })
      .click();
    await workspaceUpdated(page);
    await page.screenshot({
      path: test.info().outputPath("1440-meadow-drawn.png"),
      animations: "disabled",
    });
    // + adds Room 2 at once: named in place, its PICTURE opens, the game stays.
    await page.getByRole("button", { name: "Add a room", exact: true }).click();
    const rename2 = page.getByTestId("room-rename-input");
    await expect(rename2).toBeVisible();
    await expect(rename2).toHaveValue("Room 2");
    await rename2.press("Enter");
    await expect(page.getByTestId("part-room:2")).toContainText("Room 2");
    await expect(
      page.getByRole("region", { name: "PICTURE: PICTURE 2", exact: true }),
    ).toBeVisible();
    expect((await textHook(page)).room).toBe(1);
    // The new PICTURE counts as the room's before Update.
    await expect(page.getByTestId("workspace-unused")).toHaveCount(0);
    // A door drawn on the game, from Meadow to Room 2.
    await page.getByTestId("part-room:1:picture:1").click();
    await expect(
      page.getByRole("region", { name: "PICTURE: PICTURE 1", exact: true }),
    ).toBeVisible();
    await workspaceSaved(page);
    await clickContextAction(page, "room-action-door");
    const overlay = page.getByTestId("guided-placement");
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("Drag a box where the hero leaves");
    await page.screenshot({
      path: test.info().outputPath("1440-door-draw.png"),
      animations: "disabled",
    });
    const box = (await overlay.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.85, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.98, box.y + box.height * 0.75, { steps: 4 });
    await page.mouse.up();
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    const form = page.getByTestId("workspace-guided-form");
    await expect(form).toBeVisible();
    await form
      .getByRole("group", { name: "Destination room", exact: true })
      .getByRole("button", { name: /Room 2/ })
      .click();
    // The code stays behind Show code.
    await expect(form.getByTestId("guided-code-preview")).toBeHidden();
    await form.getByText("Show code", { exact: true }).click();
    await expect(form.getByTestId("guided-code-preview")).toContainText("new.room(2)");
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();
    expect(await workspaceDocument(page, "logic:1")).toContain("new.room(2)");
    expect((await textHook(page)).room).toBe(1); // the game stays in Meadow
    // A right-click on the game offers the same room actions.
    const gpu = page.getByTestId("gpu-canvas");
    await expect(gpu).toBeVisible();
    const at = (await gpu.boundingBox())!;
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2, { button: "right" });
    const menu = page.getByTestId("game-room-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Door", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    // Update publishes the work; then the action button offers Play Room 2.
    const action = page.getByTestId("workspace-update");
    await expect(action).toHaveAccessibleName("Update and restart Meadow");
    await action.click();
    await workspaceUpdated(page);
    await page.getByTestId("part-room:2:picture:2").click();
    await expect(action).toHaveAccessibleName("Play Room 2");
    await page.screenshot({
      path: test.info().outputPath("1440-play-room-2.png"),
      animations: "disabled",
    });
    await action.click();
    await expect.poll(async () => (await textHook(page)).room).toBe(2);
  });
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`a blank game's WORDS + adds the first room and opens WORDS at ${width}${suites(width)}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await blankGame(page, `Blank parts ${width}`);
    const parts = page.getByTestId("parts-list");
    // The phone frame keeps the parts list behind Parts, as in a game with rooms.
    if (width <= 600) {
      await expect(parts).toBeHidden();
      await page.getByTestId("workspace-parts").click();
    }
    await expect(parts).toBeVisible();
    await parts.getByRole("button", { name: "Add a word", exact: true }).click();
    await expect.poll(async () => (await textHook(page)).room).toBe(1);
    await expect(page.getByRole("tab", { name: "WORDS", exact: true })).toBeVisible();
    await expect(page.getByTestId("workspace-words-editor")).toBeVisible();
  });
}

for (const [width, height] of [
  [1063, 815],
  [390, 844],
] as const) {
  test(`room-first layout at ${width}${suites(width)}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await blankGame(page, `Room first ${width}`);
    await page.screenshot({
      path: test.info().outputPath(`${width}-blank-stage.png`),
      animations: "disabled",
      scale: "css",
    });
    await firstRoom(page, "Meadow");
    const studio = page.getByRole("region", { name: "PICTURE: PICTURE 1", exact: true });
    await expect(studio).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`${width}-meadow.png`),
      animations: "disabled",
      scale: "css",
    });
    // + adds Room 2; naming in place stays visible, also on the phone.
    await page.getByRole("button", { name: "Add a room", exact: true }).click();
    await expect(page.getByTestId("room-rename-input")).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`${width}-room-2-named.png`),
      animations: "disabled",
      scale: "css",
    });
  });
}

for (const [width, height] of [
  [1063, 815],
  [390, 844],
] as const) {
  test(`Game state keeps game names flat and reserved slots folded at ${width}${suites(width)}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByTestId("local-create-submit").click();
    const parts = page.getByTestId("parts-list");
    if (width <= 600 && !(await parts.isVisible()))
      await page.getByTestId("workspace-parts").click();
    await expect(parts).toBeVisible();
    await workspaceSaved(page);
    await page.screenshot({
      path: test.info().outputPath(`state-parts-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
    await expect(parts.getByTestId("game-state-builtin")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath(`state-parts-open-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
    await parts.getByTestId("part-state").click();
    const tab = page.getByTestId("workspace-state");
    await expect(tab).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`state-tab-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
    const gameRow = tab.locator(".editor-frame__body > table tr").filter({ hasText: "chime_done" });
    await expect(gameRow).toBeVisible();
    await expect(gameRow).toContainText("Flag 204");
    const builtIn = tab.getByTestId("state-builtin");
    await expect(builtIn).toBeVisible();
    await expect(builtIn).not.toHaveAttribute("open");
    await builtIn.locator(":scope > summary").click();
    const reserved = builtIn.locator("tr").filter({ hasText: "current_room" });
    await expect(reserved).toBeVisible();
    await expect(reserved).toContainText("Variable 0");
    await page.screenshot({
      path: test.info().outputPath(`state-tab-open-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
    const expectedNames = [
      "ego_in_water",
      "ego_hidden",
      "input_received",
      "ego_on_trigger",
      "input_handled",
      "new_room",
      "restarted",
      "no_save_loads",
      "reserved_flag_8",
      "sound_on",
      "trace_on",
      "reserved_flag_11",
      "restored",
      "inventory_select",
      "menus_on",
      "message_no_wait",
      "current_room",
      "prev_room",
      "ego_edge",
      "score",
      "edge_object",
      "edge_object_edge",
      "ego_direction",
      "max_score",
      "free_memory",
      "parser_status",
      "cycle_speed",
      "clock_seconds",
      "clock_minutes",
      "clock_hours",
      "clock_days",
      "reserved_var_15",
      "ego_view",
      "reserved_var_17",
      "reserved_var_18",
      "key_pressed",
      "computer_type",
      "message_time",
      "sound_type",
      "sound_volume",
      "input_length",
      "selected_item",
      "monitor_type",
    ];
    const rows = builtIn.locator("tr");
    await expect(rows).toHaveCount(43);
    for (const row of await rows.all()) await expect(row).toBeVisible();
    expect(await rows.locator("td:first-child > button").allTextContents()).toEqual(expectedNames);
    await expect(reserved).toContainText("The room the player is in.");
    await expect(reserved).toContainText("Used: boot_logic · LOGIC");
    await expect(rows.first()).toContainText("The hero is in water.");
    await expect(rows.last()).toContainText("The kind of screen; 3 means EGA.");
    await expect(builtIn.getByRole("button", { name: /^Add/ })).toHaveCount(0);
    await expect(builtIn).not.toContainText("chime_done");
    if (width <= 600 && !(await parts.isVisible()))
      await page.getByTestId("workspace-parts").click();
    await expect(parts).toBeVisible();
    const stateToggle = parts.getByTestId("parts-toggle-game-state");
    if ((await stateToggle.getAttribute("aria-expanded")) === "false") await stateToggle.click();
    const flag = parts
      .locator(".game-state > .state-row")
      .getByRole("button", { name: "chime_done Flag 204", exact: true });
    await expect(flag).toBeVisible();
    await expect(parts.getByTestId("game-state-builtin")).toHaveCount(0);
    await page.screenshot({
      path: test.info().outputPath(`state-parts-tab-open-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
  });
}

test("typing names a room added beside others, and a part after a double click @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const room = page.getByTestId("room-rename-input");
  await expect(room).toBeFocused();
  await page.keyboard.type("Garden");
  await expect(room).toHaveValue("Garden");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("part-room:2")).toContainText("Garden");
  await page.getByTestId("part-view:0").dblclick();
  const view = page.getByRole("textbox", { name: "New name for hero_view", exact: true });
  await expect(view).toBeFocused();
  await page.keyboard.type("hero");
  await expect(view).toHaveValue("hero");
});
