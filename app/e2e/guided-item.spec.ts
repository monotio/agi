import { test, expect, reviewShot } from "./test.ts";
import type { Locator, Page } from "@playwright/test";
import type { WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import {
  isolateStorage,
  screenText,
  textHook,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import {
  addWorkspaceAction,
  clickContextAction,
  focusWorkspaceGame,
  openWorkspaceLogic,
} from "./workspaceShared.ts";

async function lying(page: Page): Promise<{ x: number; y: number }[]> {
  return page.evaluate(async () => {
    const probe = (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } })
      .__AGI_PROJECT__;
    const objects = (await probe.query("objects")) ?? [];
    return objects.filter(({ num }) => num > 0).map(({ x, y }) => ({ x, y }));
  });
}

for (const width of [1280, 390] as const)
  test(`a thing to pick up is named, placed, drawn and taken without code at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
    await isolateStorage(page);
    await page.goto("/");
    await page.getByTestId("create-adventure-toggle").click();
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByTestId("local-create-submit").click();
    await waitForRoom(page, 1);
    await workspaceUpdated(page);

    const shot = (name: string) => reviewShot(page, `${name}-${width}`);
    if (width === 390) await page.getByTestId("workspace-parts").click();
    await page.getByTestId("part-room:1").click();
    await clickContextAction(page, "room-action-add-item");
    const form = page.getByTestId("workspace-guided-form");
    const name = form.getByLabel("What is it called?", { exact: true });
    const answer = form.getByLabel(/^When the player types/);
    await expect(answer).toHaveValue("");
    await name.fill("Key");
    await expect(answer, "the suggestion is text to keep or change").toHaveValue(
      "You take the key.",
    );
    await shot("item-form");
    await answer.fill("The key is yours.");
    await name.fill("Old key");
    await expect(answer).toHaveValue("The key is yours.");
    await form.getByRole("button", { name: "Move it", exact: true }).click();
    const placement = page.getByTestId("guided-placement");
    await expect(placement).toContainText("Drag the thing to its place");
    const game = (await placement.boundingBox())!;
    await page.mouse.move(game.x + game.width * 0.5, game.y + game.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(game.x + game.width * 0.25, game.y + game.height * 0.8, { steps: 4 });
    await page.mouse.up();
    await shot("item-place");
    await placement.getByRole("button", { name: "Done", exact: true }).click();
    await shot("item-placed");
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();

    // The new drawing is open under the name of the thing, ready for the pencil.
    await expect(page.getByRole("tab", { selected: true })).toContainText("old_key_view · VIEW 1");
    const canvas = page.getByTestId("view-canvas");
    await expect(canvas).toBeVisible();
    const cel = (await canvas.boundingBox())!;
    await page.mouse.move(cel.x + cel.width * 0.3, cel.y + cel.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(cel.x + cel.width * 0.7, cel.y + cel.height * 0.7, { steps: 6 });
    await page.mouse.up();
    await shot("item-drawn");

    await page.getByTestId("workspace-update").click();
    await workspaceUpdated(page);
    await expect.poll(async () => (await lying(page)).length).toBe(1);
    const [key] = await lying(page);
    expect(key!.x, "the key lies on the left, where it was dragged").toBeLessThan(80);

    await focusWorkspaceGame(page);
    await shot("item-in-game");
    await page.keyboard.type("pick up old key");
    await page.keyboard.press("Enter");
    await expect.poll(() => screenText(page)).toContain("The key is yours.");
    await shot("item-taken");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await textHook(page)).modal).toBeNull();
    expect(await lying(page), "the key is gone from the room").toEqual([]);
    await page.keyboard.press("Tab");
    await expect.poll(async () => (await textHook(page)).rows.join(" ")).toContain("old key");
    await shot("item-carried");
  });

async function openForm(page: Page, action: string): Promise<Locator> {
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-submit").click();
  await waitForRoom(page, 1);
  await workspaceUpdated(page);
  if (page.viewportSize()!.width <= 600) await page.getByTestId("workspace-parts").click();
  await page.getByTestId("part-room:1").click();
  await clickContextAction(page, action);
  return page.getByTestId("workspace-guided-form");
}

test("a refused name is forgotten as soon as the name changes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  let form = await openForm(page, "room-action-add-item");
  const name = form.getByLabel("What is it called?", { exact: true });
  await name.fill("key");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  await page.getByTestId("part-room:1").click();
  await clickContextAction(page, "room-action-add-item");
  form = page.getByTestId("workspace-guided-form");
  await name.fill("key");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  const refused = form.getByText("OBJECTS already has a key. Choose another name.");
  await expect(refused).toBeInViewport({ ratio: 1 });
  await reviewShot(page, "item-refused");
  await name.fill("red apple");
  await expect(refused).toBeHidden();
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
});

test("the drawing of a new thing belongs to its room before the update", async ({ page }) => {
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
  await addWorkspaceAction(page, "Place hero", { VIEW: "0", X: "60", Y: "120" }, "logic:2");
  await waitForRoom(page, 2);

  // The game stands in the Garden while the thing goes to the Meadow.
  await page.getByTestId("part-room:1").click();
  await clickContextAction(page, "room-action-add-item");
  const form = page.getByTestId("workspace-guided-form");
  await form.getByLabel("What is it called?", { exact: true }).fill("lamp");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByRole("tab", { selected: true })).toContainText("lamp_view");
  await expect(page.getByTestId("workspace-update")).toHaveAccessibleName("Update and play Meadow");
  await expect(page.getByText(/^Not used by/)).toBeHidden();
  await reviewShot(page, "item-other-room");
  await workspaceUpdated(page);
  await expect(page.getByTestId("workspace-update")).toContainText("Meadow");
});

for (const [action, title] of [
  ["room-action-add-item", "a thing to pick up"],
  ["room-action-door", "a door"],
] as const)
  test(`the form for ${title} keeps Add and Cancel in sight on a phone @phone`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 393, height: 659 });
    await isolateStorage(page);
    const form = await openForm(page, action);
    if (action === "room-action-door") {
      const overlay = page.getByTestId("guided-placement");
      await expect(overlay).toBeVisible();
      const game = (await overlay.boundingBox())!;
      await page.mouse.move(game.x + game.width * 0.6, game.y + game.height * 0.6);
      await page.mouse.down();
      await page.mouse.move(game.x + game.width * 0.8, game.y + game.height * 0.8, { steps: 4 });
      await page.mouse.up();
      await overlay.getByRole("button", { name: "Done", exact: true }).click();
      await form.getByRole("button", { name: "New room", exact: true }).click();
    } else await form.getByLabel("What is it called?", { exact: true }).fill("lamp");
    await expect(form).toBeVisible();
    await reviewShot(page, `phone-${action}`);
    for (const label of ["Add", "Cancel"])
      await expect(
        form.getByRole("button", { name: label, exact: true }),
        `the whole ${label} button is in sight`,
      ).toBeInViewport({ ratio: 1 });
    await form.evaluate((element) => (element.scrollTop = element.scrollHeight));
    await reviewShot(page, `phone-${action}-end`);
    const last = form.locator(":scope > :nth-last-child(2)");
    const [content, submit] = [
      await last.boundingBox(),
      await form.getByRole("button", { name: "Add", exact: true }).boundingBox(),
    ];
    expect(content!.y + content!.height, "the end of the form is not covered").toBeLessThanOrEqual(
      submit!.y,
    );
  });
