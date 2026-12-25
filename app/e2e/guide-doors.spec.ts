import type { Page } from "@playwright/test";
import {
  isolateStorage,
  screenText,
  textHook,
  waitForCycles,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import {
  addWorkspaceAction,
  addWorkspaceResponse,
  clickContextAction,
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";

/** The starter's Meadow and a Garden with the hero in it, as the first game guide makes them. */
async function meadowAndGarden(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-submit").click();
  await waitForRoom(page, 1);
  await workspaceUpdated(page);
  await addWorkspaceAction(page, "Add a room", { "Room name": "Garden" }, "world");
  await openWorkspaceLogic(page, 2);
  await clickContextAction(page, "room-action-place-ego");
  await page
    .getByTestId("workspace-guided-form")
    .getByRole("button", { name: "Place hero" })
    .click();
  await workspaceUpdated(page);
}

/**
 * Step 4 of docs/first-game.md: a tall, thin box down one edge of the running game. With `arrival`
 * the hero is dragged to the edge of the other room where the door back is.
 */
async function drawDoor(
  page: Page,
  edge: "left" | "right",
  destination: string,
  arrival = false,
): Promise<void> {
  await clickContextAction(page, "room-action-door");
  const overlay = page.getByTestId("guided-placement");
  await expect(overlay).toBeVisible();
  const game = (await overlay.boundingBox())!;
  const start = edge === "right" ? game.x + game.width - 14 : game.x + 2;
  await page.mouse.move(start, game.y + game.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(start + 12, game.y + game.height * 0.95, { steps: 6 });
  await page.mouse.up();
  await reviewShot(page, `door-${edge}`);
  await overlay.getByRole("button", { name: "Done", exact: true }).click();
  const form = page.getByTestId("workspace-guided-form");
  await form.getByRole("button", { name: new RegExp(destination) }).click();
  if (arrival) {
    await form.getByRole("button", { name: "Hero arrives here", exact: true }).click();
    await expect(overlay).toBeVisible();
    const back = edge === "right" ? game.x + 6 : game.x + game.width - 10;
    await page.mouse.click(back, game.y + game.height * 0.75);
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    await expect(form).toBeVisible();
    await reviewShot(page, `arrival-${edge}`);
    // The form shows where he will stand, also when he was dragged onto the door there.
    await form.getByText("Exact numbers", { exact: true }).click();
    const [x, y] = await Promise.all(
      ["X", "Y"].map((axis) => form.getByLabel(`Arrival ${axis}`, { exact: true }).inputValue()),
    );
    await form.getByText("Show code", { exact: true }).click();
    await expect(form.getByTestId("guided-code-preview")).toContainText(
      `position(o0, ${x}, ${y});`,
    );
  }
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
}

async function say(page: Page, command: string, answer: string): Promise<void> {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await screenText(page)).replace(/[#\s]+/g, " "), { intervals: [100] })
    .toContain(answer);
  await page.keyboard.press("Enter");
}

test("doors drawn down the edges, as the first game guide says, lead to its end", async ({
  page,
}) => {
  await meadowAndGarden(page);

  await openWorkspaceLogic(page, 1);
  await drawDoor(page, "right", "Garden");
  await openWorkspaceLogic(page, 2);
  await drawDoor(page, "left", "Meadow");
  await workspaceUpdated(page);

  // The key and the cottage, as steps 5 and 6 leave them.
  await replaceWorkspaceDocument(page, "inventory", '[{"name":"key","startingRoom":2}]');
  await openWorkspaceLogic(page, 2);
  await addWorkspaceResponse(page, "get key", "You lift the pot and take the key.");
  const garden = await workspaceDocument(page, "logic:2");
  await replaceWorkspaceDocument(
    page,
    "logic:2",
    garden.replace('if (said("get", "key")) {', "$&\n  get(i0);"),
  );
  await addWorkspaceAction(page, "Add a room", { "Room name": "Cottage" }, "world");
  const cottage = await workspaceDocument(page, "logic:3");
  await replaceWorkspaceDocument(
    page,
    "logic:3",
    cottage.replace("show.pic();", '$&\n  print("You are home. The end.");'),
  );
  const meadow = await workspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(
    page,
    "logic:1",
    meadow.replace(
      'if (said("open", "door"))',
      `if (said("open", "door")) {
  if (has(i0)) {
    print("The key turns and the red door opens.");
    new.room(3);
  } else {
    print("The cottage door is locked.");
  }
}
$&`,
    ),
  );

  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await waitForRoom(page, 1);
  await expect(page.getByTestId("input-line")).toBeFocused();
  await say(page, "open door", "The cottage door is locked.");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () => (await textHook(page)).room, {
      message: "the door on the right leads to the Garden",
      timeout: 20_000,
    })
    .toBe(2);
  await say(page, "get key", "You lift the pot and take the key.");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await page.keyboard.press("ArrowLeft");
  await expect
    .poll(async () => (await textHook(page)).room, {
      message: "the door on the left leads back to the Meadow",
      timeout: 20_000,
    })
    .toBe(1);
  await say(page, "open door", "The key turns and the red door opens.");
  await expect
    .poll(async () => (await screenText(page)).replace(/[#\s]+/g, " "))
    .toContain("You are home. The end.");
  await reviewShot(page, "guide-end");
});

test("a hero dragged to the edge where the door back is stays where he arrives", async ({
  page,
}) => {
  await meadowAndGarden(page);
  await openWorkspaceLogic(page, 1);
  await drawDoor(page, "right", "Garden", true);
  await openWorkspaceLogic(page, 2);
  await drawDoor(page, "left", "Meadow", true);
  await workspaceUpdated(page);

  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await waitForRoom(page, 1);
  await expect(page.getByTestId("input-line")).toBeFocused();
  for (const [key, room] of [
    ["ArrowRight", 2],
    ["ArrowLeft", 1],
    ["ArrowRight", 2],
  ] as const) {
    await page.keyboard.press(key);
    await expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(room);
    // The page can hear of the new room just before its LOGIC has placed the hero.
    await waitForCycles(page, 2);
    const { egoX, egoY } = await textHook(page);
    for (let look = 0; look < 5; look++) {
      await waitForCycles(page, 5);
      const now = await textHook(page);
      expect([now.room, now.egoX, now.egoY], "he waits beside the door").toEqual([
        room,
        egoX,
        egoY,
      ]);
    }
    await reviewShot(page, `arrived-${room}`);
  }
});
