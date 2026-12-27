import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { testProjectId } from "../test/identity.ts";
import {
  cacheGame,
  enterCreateMode,
  textHook,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import { focusWorkspaceGame } from "./workspaceShared.ts";

test.use({ viewport: { width: 1440, height: 900 } });
async function boot(page: Page): Promise<void> {
  const game = createContainer();
  const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;
  game.putResource(
    "logic",
    0,
    logic("if(!isset(f200)){set(f200);accept.input();new.room(1);}call.v(v0);return;"),
  );
  game.putResource(
    "logic",
    1,
    logic(
      "if(isset(f5)){assignn(v30,5);load.pic(v30);draw.pic(v30);discard.pic(v30);show.pic();}return;",
    ),
  );
  game.putResource("picture", 5, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  game.putResource(
    "logic",
    2,
    logic("if(isset(f5)){assignn(v30,6);load.pic(v30);draw.pic(v30);show.pic();}return;"),
  );
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("workspace-keyboard"),
    title: "Keyboard fixture",
    provider: "stub",
    model: "stub",
    imported: false,
    roomGeneration: true,
    authoringState: {
      authoring: {
        version: 1,
        bindings: {},
        world: {
          rooms: {
            "1": { title: "Meadow", description: "A green meadow.", exits: {} },
            "2": { title: "Missing art", description: "A room awaiting its picture.", exits: {} },
          },
          facts: {},
          quests: {},
        },
        sources: { logics: [[0, "return;"]] },
      },
    },
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await enterCreateMode(page);
  await expect(page.getByTestId("parts-list")).toBeVisible();
}
async function mod(page: Page): Promise<string> {
  return (await page.evaluate(() => /mac|iphone|ipad|ios/i.test(navigator.platform)))
    ? "Meta"
    : "Control";
}

test("palette and quick open work from the keyboard @webkit-desktop", async ({ page }, info) => {
  await boot(page);
  const modifier = await mod(page);
  const input = page.getByTestId("input-line");
  await input.focus();
  await page.keyboard.press(`${modifier}+Shift+P`);
  const palette = page.getByRole("combobox", { name: "Command palette" });
  await expect(palette).toBeFocused();
  await expect(palette).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("option", { name: /Step over/ })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.keyboard.press("End");
  const lastId = await palette.getAttribute("aria-activedescendant");
  await expect(page.locator(`[id="${lastId}"]`)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await reviewShot(page, `${info.project.name || "chromium"}-palette`);
  await page.keyboard.type("toggle parts");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.getByTestId("parts-list")).toBeHidden();
  await expect(input).toBeFocused();
  await page.keyboard.press(`${modifier}+B`);
  await expect(page.getByTestId("parts-list")).toBeVisible();

  await page.keyboard.press(`${modifier}+P`);
  const quick = page.getByRole("combobox", { name: "Quick open" });
  await expect(quick).toBeFocused();
  await expect(page.getByRole("option", { name: /Meadow.*Room 1.*LOGIC 1/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Missing art.*Room 2/ })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await reviewShot(page, `${info.project.name || "chromium"}-quick-open`);
  await page.keyboard.type(">toggle parts");
  await expect(page.getByRole("combobox", { name: "Command palette" })).toBeFocused();
  await expect(page.getByRole("option", { name: /Toggle parts list/ })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await page.keyboard.press(`${modifier}+P`);
  await expect(quick).toBeFocused();
  await page.keyboard.type("meadow");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  const studio = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await expect(studio).toBeVisible();
  await expect(page.getByTestId("project-tab-logic:1")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press(`${modifier}+Shift+P`);
  await expect(palette).toBeFocused();
  await page.keyboard.type("step over");
  await page.keyboard.press("Enter");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await expect(studio).toBeVisible();
  await expect(input).toHaveValue("");
});

test("Save keys in Create keep the browser's Save page window closed @webkit-desktop", async ({
  page,
}) => {
  await boot(page);
  const modifier = await mod(page);
  await page.evaluate(() => {
    const kept: boolean[] = [];
    Object.assign(window, { kept });
    // Registered last, so it hears what every handler of the page decided.
    window.addEventListener("keydown", (event) => {
      if (event.key === "s") kept.push(event.defaultPrevented);
    });
  });
  const input = page.getByTestId("input-line");
  await input.focus();
  await page.keyboard.press(`${modifier}+s`);
  await page.getByTestId("part-room:1:logic").click();
  const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await editor.locator(".view-lines").click();
  await page.keyboard.press(`${modifier}+s`);
  await page.getByTestId("part-words").click();
  await page.getByRole("textbox", { name: "Find a word", exact: true }).focus();
  await page.keyboard.press(`${modifier}+s`);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { kept: boolean[] }).kept))
    .toEqual([true, true, true]);
  await expect(input).toHaveValue("");
});

test("Tab belongs to the game in Create too, and Shift+Tab leaves it @webkit-desktop", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-submit").click();
  await waitForRoom(page, 1);
  await workspaceUpdated(page);
  await focusWorkspaceGame(page);
  const input = page.getByTestId("input-line");
  const keys = page.getByTestId("workspace-game-keys");
  await expect(keys).toHaveText("Keys go to the game");
  await expect(input).toHaveAccessibleDescription("Shift+Tab leaves the game");
  await page.keyboard.press("Tab");
  await expect.poll(async () => (await textHook(page)).modal).toBe("inventory");
  await expect(input).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await page.keyboard.press("Shift+Tab");
  await expect(input).not.toBeFocused();
  await expect(keys).toHaveText("Click the game to play");
  // Outside the game, Tab moves from control to control as on any page. The bar below the game
  // is the last of them: going back past the first control leads there.
  const run = page.getByRole("button", { name: "Test run", exact: true });
  const reached = () => run.evaluate((button) => button === document.activeElement);
  for (let press = 0; press < 100 && !(await reached()); press++)
    await page.keyboard.press("Shift+Tab");
  await expect(run).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(keys).toBeFocused();
  expect((await textHook(page)).modal).toBeNull();

  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(input).toHaveAccessibleDescription("Shift+Tab leaves the game");
});

test("focus zones isolate game input and Help lists registered shortcuts @webkit-desktop", async ({
  page,
}) => {
  await boot(page);
  await page.getByTestId("part-room:1:logic").click();
  const modifier = await mod(page);
  const input = page.getByTestId("input-line");
  await input.focus();
  await page.keyboard.press("Shift+F6");
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
  await page.keyboard.press("Shift+F6");
  const parts = page.getByTestId("parts-list");
  await expect(parts).toBeFocused();
  await expect(parts).toHaveAttribute("data-focus-zone-active", "");
  await expect(page.locator(".focus-zone-announcement")).toHaveText("Parts focused");
  await page.keyboard.type("look");
  await expect(input).toHaveValue("");
  await page.keyboard.press("F6");
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
  await page.keyboard.press("F6");
  await expect(page.locator(".play-area")).toBeFocused();
  await page.keyboard.type("look");
  await expect(input).toHaveValue("look");
  await input.fill("");
  await page.keyboard.press("F6");
  await expect(input).toBeFocused();
  await page.keyboard.press("Shift+F6");
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
  await page.keyboard.press("Shift+F6");
  await expect(parts).toBeFocused();
  await page.keyboard.press("F6");
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
  await page.keyboard.type("editor typing");
  await expect(input).toHaveValue("");
  await page.keyboard.press("Control+Backquote");
  await expect(input).toBeFocused();
  await expect(page.locator(".focus-zone-announcement")).toHaveText("Game focused");
  expect((await textHook(page)).room).toBe(1);
  await page.keyboard.press(`${modifier}+Shift+P`);
  await page.keyboard.type("keyboard shortcuts");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Keyboard shortcuts" })).toBeVisible();
  await expect(page.getByRole("row", { name: /Quick open/ })).toContainText("P");
  const listed = await page
    .getByRole("region", { name: "Keyboard shortcuts" })
    .getByRole("rowheader")
    .allTextContents();
  expect(listed.map((name) => name.trim())).toContain("Run room");
  expect(listed.join()).not.toContain("=>");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Help", exact: true })).toBeHidden();
  await page.getByTestId("help-menu").focus();
  await expect(page.getByTestId("help-menu")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Help", exact: true })).toBeVisible();
  await page.getByTestId("btn-keyboard-shortcuts").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await parts.focus();
  await page.keyboard.press(`${modifier}+Enter`);
  await expect(page).toHaveURL(/#create\//);
  await expect(parts).toBeVisible();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page).toHaveURL(/#play\//);
  await expect(input).toBeFocused();
  await expect(parts).toBeHidden();
  await page.keyboard.type("look");
  await expect(input).toHaveValue("look");
  await page.keyboard.press(`${modifier}+Shift+P`);
  await expect(page.getByRole("combobox")).toHaveCount(0);
});

test("Close editor works from the command palette and never promises the browser's Mod+W", async ({
  page,
}) => {
  await boot(page);
  const modifier = await mod(page);
  await page.getByTestId("part-room:1:logic").click();
  await expect(page.getByTestId("project-tab-logic:1")).toHaveAttribute("aria-selected", "true");

  // Help → Keyboard shortcuts lists Close editor without a Mod+W keycap.
  await page.keyboard.press(`${modifier}+Shift+P`);
  await page.keyboard.type("keyboard shortcuts");
  await page.keyboard.press("Enter");
  const shortcuts = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  const closeRow = shortcuts.getByRole("row", { name: /Close editor/ });
  await expect(closeRow).toBeVisible();
  await expect(closeRow.locator("td")).toHaveText("");
  await page.keyboard.press("Escape");

  // The LOGIC key sheet does not promise Mod+W either.
  await page.getByTestId("workspace-keys").click();
  const sheet = page.getByTestId("studio-key-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet).not.toContainText("Close this editor");
  await page.keyboard.press("Escape");

  // Command palette still closes the open editor tab.
  await page.keyboard.press(`${modifier}+Shift+P`);
  await page.keyboard.type("close editor");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("project-tab-logic:1")).toHaveCount(0);
});
