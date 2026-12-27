import { test, expect } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  isolateStorage,
  textHook,
  configureAi,
  enterCreateMode,
  enterPlayMode,
  openWorldMap,
  openWorldRoom,
  waitForCycles,
  workspaceSaved,
} from "./engineProbe.ts";
import { start } from "./pictureWorkspaceShared.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { VOCABULARY } from "../../src/vocabulary.ts";

async function openStarter(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceSaved(page);
}

/** The starter with a built Garden, room 8, that leads back to room 1. */
async function openGarden(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
}

// Rule: the World map in Create is a tab like any other, beside the running game.
test("the World map opens as a tab from the top bar and Quick open, while the game goes on @webkit-desktop", async ({
  page,
}) => {
  await openStarter(page);
  const button = page.getByTestId("btn-world-map");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  const map = await openWorldMap(page);
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("world-map")).toHaveCount(0);
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect(page.locator(".game-surface:visible")).toHaveCount(1);
  await waitForCycles(page, 3);
  expect((await textHook(page)).paused).toBe(false);
  await page.screenshot({ path: test.info().outputPath("map-tab.png"), animations: "disabled" });

  const tabs = page.getByTestId("project-studio-tabs");
  const tab = tabs.getByRole("tab", { name: "World map", exact: true });
  await page.getByTestId("part-notes").click();
  await expect(map).toBeHidden();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("ControlOrMeta+p");
  const chooser = page.getByRole("dialog");
  await chooser.getByRole("combobox").fill("Open World map");
  await chooser.getByRole("option", { name: /Open World map/ }).click();
  await expect(map).toBeVisible();
  await expect(tab).toHaveCount(1);
  // The keyboard is on the map, not in the game's command line.
  await expect(map).toBeFocused();
  await page.keyboard.press("?");
  const keys = page.getByRole("dialog", { name: /World map/ });
  await expect(keys).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(keys).toBeHidden();

  // The tab is there again after a reload, with the hero's room.
  await workspaceSaved(page);
  await page.reload();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(map.getByTestId("map-detail")).toHaveAttribute("data-room", "1");
  await tabs.getByRole("button", { name: "Close World map" }).click();
  await expect(map).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-pressed", "false");
});

// Rule: a click selects a room and shows its card. A double click opens its PICTURE.
test("a click on the World map shows the room's card, and a double click opens its PICTURE @webkit-desktop", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  const rooms = map.locator(".map-node");
  await expect.poll(() => rooms.count()).toBeGreaterThan(1);
  const card = await openWorldRoom(map, 8);
  await expect(map.getByTestId("map-node-8")).toHaveAttribute("aria-pressed", "true");
  await expect(map.getByTestId("map-node-1")).toHaveAttribute("aria-pressed", "false");
  await expect(card.getByRole("textbox", { name: "Room name" })).toHaveValue("Garden");
  await expect(page.getByTestId("part-room:8")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("picture-studio")).toHaveCount(0);

  const chosen = page.getByTestId("project-studio-tabs").getByRole("tab", { selected: true });
  await map.getByTestId("map-node-8").dblclick();
  await expect(chosen).toContainText("PICTURE");
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  await openWorldMap(page);
  await expect(card).toHaveAttribute("data-room", "8");
  await card.getByRole("button", { name: "LOGIC", exact: true }).click();
  await expect(chosen).toContainText("LOGIC 8");
  await openWorldMap(page);
  await card.getByRole("button", { name: "PICTURE", exact: true }).click();
  await expect(chosen).toContainText("PICTURE");
});

test("the room's card stands beside the World map, and below it when the tab is narrow", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  const places = async () => {
    const graph = (await map.getByTestId("map-graph-pane").boundingBox())!;
    const card = (await map.getByTestId("map-detail").boundingBox())!;
    return card.x >= graph.x + graph.width - 1
      ? "beside"
      : card.y >= graph.y + graph.height - 1
        ? "below"
        : "over";
  };
  await expect.poll(places).toBe("beside");
  await page.getByTestId("workspace-agent").click();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await expect.poll(places).toBe("below");
  // On a small laptop every exit still says where it leads.
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(places).toBe("below");
  await openWorldRoom(map, 8);
  const exit = map.getByTestId("map-exit").first().getByRole("button").first();
  await expect.poll(async () => (await exit.boundingBox())!.width).toBeGreaterThan(80);
  await map.getByRole("button", { name: "Add an exit" }).click();
  const target = map.getByRole("combobox", { name: "Leads to" });
  await expect.poll(async () => (await target.boundingBox())!.width).toBeGreaterThan(100);
  await page.screenshot({ path: test.info().outputPath("narrow.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("agent-panel-close").click();
  await expect.poll(places).toBe("below");
});

test("rooms on the World map are reached and picked with the keyboard, and an exit leads on to its room", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  const garden = map.getByRole("button", { name: "Garden (Room 8)" });
  await expect(garden).toBeVisible();
  await map.getByTestId("map-add-room").focus();
  for (let i = 0; i < 20 && !(await garden.evaluate((el) => el === document.activeElement)); i++)
    await page.keyboard.press("Shift+Tab");
  await expect(garden).toBeFocused();
  await page.keyboard.press("Enter");
  const card = map.getByRole("region", { name: "Garden" });
  await expect(card).toHaveAttribute("data-room", "8");
  const exit = card.getByTestId("map-exit").getByRole("button").first();
  const next = (await exit.textContent())!.trim();
  await exit.press("Enter");
  await expect(map.getByRole("region", { name: next })).toBeFocused();
});

test("the keyboard stays on the World map when the control that it was on goes away", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  const card = await openWorldRoom(map, 8);
  const more = card.getByRole("button", { name: "Add an exit" });
  await more.press("Enter");
  await expect(card.getByRole("textbox", { name: "Exit" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();

  await map.getByRole("button", { name: "Add a room" }).press("Enter");
  await expect(map.getByTestId("plan-room-title")).toBeFocused();
  const planned = map.getByTestId("map-detail");
  const room = await planned.getAttribute("data-room");
  expect(room).not.toBe("8");
  await planned.getByRole("button", { name: "Room actions" }).press("Enter");
  await page.getByTestId("map-remove-room").press("Enter");
  await expect(map.getByTestId(`map-node-${room}`)).toHaveCount(0);
  await expect(planned).not.toHaveAttribute("data-room", room!);
  await expect(planned).toBeFocused();
});

// Rule: a built room keeps the name that everybody reads when an exit of the plan leads to it.
test("an exit to the first room of a new game does not change its name", async ({ page }) => {
  await openStarter(page);
  const map = await openWorldMap(page);
  const first = page.getByTestId("part-room:1");
  await expect(first).toContainText("Meadow");
  await map.getByRole("button", { name: "Add a room" }).click();
  const card = map.getByTestId("map-detail");
  await card.getByRole("button", { name: "Add an exit" }).click();
  await card.getByRole("textbox", { name: "Exit" }).fill("down");
  await card.getByRole("combobox", { name: "Leads to" }).selectOption({ label: "Meadow" });
  await card.getByTestId("plan-exit-add").click();
  await expect(card.getByTestId("map-exit")).toContainText("Meadow");
  await expect(map.getByTestId("map-node-1")).toContainText("Meadow");
  await expect(first).toContainText("Meadow");
  await openWorldRoom(map, 1);
  await expect(card.getByRole("textbox", { name: "Room name" })).toHaveAttribute(
    "placeholder",
    "Meadow",
  );
});

// Rule: Playing notes are the person's own. Only this button moves one to the text the Agent reads.
test("a Playing note goes to What happens here in one step, and Undo takes it out again", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  const card = await openWorldRoom(map, 8);
  const text = card.getByRole("textbox", { name: "What happens here" });
  const note = card.getByRole("textbox", { name: "Playing notes" });
  const move = card.getByRole("button", { name: "Add to What happens here" });
  await expect(note).toHaveAttribute("placeholder", "Only for you");
  await expect(move).toHaveCount(0);
  await text.fill("Roses grow here.");
  await note.fill("The gate squeaks.");
  await move.click();
  await expect(text).toHaveValue("Roses grow here.\nThe gate squeaks.");
  await expect(note).toHaveValue("");
  await expect(move).toHaveCount(0);
  await workspaceSaved(page);
  await page.reload();
  await expect(card).toHaveAttribute("data-room", "1");
  await openWorldRoom(map, 8);
  await expect(text).toHaveValue("Roses grow here.\nThe gate squeaks.");
  await expect(note).toHaveValue("");
  await page.getByTestId("workspace-undo").click();
  await expect(text).toHaveValue("Roses grow here.");
  await page.getByTestId("workspace-undo").click();
  await expect(text).toHaveValue("");
});

test("a Playing note from Play is there in Create, and stays out of What happens here", async ({
  page,
}) => {
  await openGarden(page);
  await enterPlayMode(page);
  const found = await openWorldMap(page);
  await openWorldRoom(found, 1);
  await found.getByRole("textbox", { name: "Playing notes" }).fill("Look behind the tree");
  await expect(found.getByRole("button", { name: "Add to What happens here" })).toHaveCount(0);
  await found.getByTestId("map-close").click();
  await enterCreateMode(page);
  const card = await openWorldRoom(await openWorldMap(page), 1);
  await expect(card.getByRole("textbox", { name: "Playing notes" })).toHaveValue(
    "Look behind the tree",
  );
  await expect(card.getByRole("textbox", { name: "What happens here" })).not.toHaveValue(/tree/);
});

// Rule: planned rooms stand among the rooms, and look different until they are built.
test("a room planned on the World map stands in the parts list, which leads back to it @webkit-desktop", async ({
  page,
}) => {
  await openGarden(page);
  const map = await openWorldMap(page);
  await map.getByRole("button", { name: "Add a room" }).click();
  await expect(page.getByTestId("plan-room-title")).toBeFocused();
  await page.keyboard.type("Boat house");
  await page.keyboard.press("Tab");
  const card = map.getByRole("region", { name: "Boat house" });
  const room = Number(await card.getAttribute("data-room"));
  const row = page.getByTestId(`part-room:${room}`);
  await expect(row).toHaveText(/Boat house.*Planned/);
  await expect(page.getByTestId("part-room:8")).not.toContainText("Planned");
  await expect(card.getByRole("button", { name: "Build this room" })).toBeVisible();
  await expect(card.getByRole("button", { name: "PICTURE" })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("planned.png"), animations: "disabled" });

  await openWorldRoom(map, 8);
  await page.getByTestId("part-notes").click();
  await expect(map).toBeHidden();
  // The room's name is changed on its card. The row is no part of the game yet.
  await row.dblclick();
  await expect(page.getByTestId("room-rename-input")).toHaveCount(0);
  await expect(map).toBeVisible();
  await expect(card).toBeVisible();
  await expect(row).toHaveAttribute("aria-current", "true");
  await page.getByTestId("part-notes").click();
  await page.keyboard.press("ControlOrMeta+p");
  const chooser = page.getByRole("dialog");
  await chooser.getByRole("combobox").fill("Boat");
  await chooser.getByRole("option", { name: /^Boat house.* Planned$/ }).click();
  await expect(card).toBeVisible();

  // The + beside ROOMS makes a room that is in the game at once.
  const rooms = page
    .getByTestId("parts-list")
    .locator("section", { has: page.getByRole("heading", { name: "ROOMS", exact: true }) });
  await rooms.locator(".parts-add").first().click();
  const name = page.getByTestId("room-rename-input");
  await name.fill("Pier");
  await name.press("Enter");
  await expect(rooms.locator("[data-part-row]", { hasText: "Pier" }).first()).not.toContainText(
    "Planned",
  );
  await expect(rooms.getByText("Planned", { exact: true })).toHaveCount(1);
});

test("what is typed while an exit is being added stays in the form", async ({ page }) => {
  await openGarden(page);
  // The project takes one change at a time. This one waits for its turn.
  await page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const { editPlan } = session;
    session.editPlan = async (...args) => {
      await new Promise<void>((go) => Object.assign(window, { nextChange: go }));
      return editPlan(...args);
    };
  });
  const card = await openWorldRoom(await openWorldMap(page), 8);
  await card.getByRole("button", { name: "Add an exit" }).click();
  const exit = card.getByRole("textbox", { name: "Exit" });
  await expect(exit).toBeFocused();
  await exit.fill("gate");
  await card.getByRole("combobox", { name: "Leads to" }).selectOption({ label: "Home" });
  await exit.press("Enter");
  await expect(card.getByTestId("plan-exit-add")).toBeDisabled();
  await exit.fill("window");
  const goOn = () =>
    page.evaluate(() => (window as unknown as { nextChange(): void }).nextChange());
  await goOn();
  await expect(card.getByTestId("map-exit").filter({ hasText: "gate" })).toBeVisible();
  await expect(exit).toHaveValue("window");
  await exit.press("Enter");
  await goOn();
  await expect(card.getByTestId("map-exit").filter({ hasText: "window" })).toBeVisible();
  await expect(exit).toHaveCount(0);
});

test("Play uses the shared Agent name and retains hint mode", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  const button = page.getByTestId("menu-agent");
  await expect(button).toHaveText(VOCABULARY.agent.label);
  await expect(button).toHaveAttribute("title", "Ask questions or get hints about this game.");
  await button.click();
  const drawer = page.getByTestId("workspace-agent-panel");
  const heading = drawer.getByRole("heading", { name: "Agent", exact: true });
  await expect(heading).toBeVisible();
  await expect(heading).toHaveAttribute("title", "Ask questions or get hints about this game.");
  await expect(drawer.getByTestId("agent-read-only")).toHaveText("Read only");
  await drawer.getByTestId("agent-message").fill("Give me a hint");
  await drawer.getByTestId("agent-send").click();
  await expect(drawer.getByTestId("agent-conversation")).toContainText("Give me a hint");
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
});
