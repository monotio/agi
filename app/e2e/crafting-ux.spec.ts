import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { start, open } from "./pictureWorkspaceShared.ts";
import {
  clickContextAction,
  clickPictureCell,
  replaceWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";
import { textHook, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";

test.use({ viewport: { width: 1440, height: 900 } });

function session(page: Page) {
  return page.evaluate(() => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    return probe.__AGI_PROJECT__.getSession() !== null;
  });
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function openViewBytes(page: Page): Promise<string> {
  const bytes = await page.evaluate(() => {
    const bytes = window.__AGI_VIEW__?.bytes();
    return bytes ? [...bytes].join(",") : null;
  });
  if (bytes === null) throw new Error("The open VIEW editor is unavailable");
  return bytes;
}

async function picturePoint(
  studio: ReturnType<Page["getByTestId"]>,
  x: number,
  y: number,
): Promise<{ x: number; y: number }> {
  const pane = studio.locator(".studio-pane").last();
  const box = (await pane.boundingBox())!;
  return {
    x: box.x + ((x + 0.5) * box.width) / 160,
    y: box.y + ((y + 0.5) * box.height) / 168,
  };
}

async function addRoom(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const rename = page.getByTestId("room-rename-input");
  await expect(rename).toBeVisible();
  await rename.fill(name);
  await rename.press("Enter");
  await workspaceUpdated(page);
}

test("picture Undo removes open line points before committed strokes @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await open(page, "part-room:8:picture:8");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  const points = studio.locator('.studio-pane[data-layer="visual"] .tool-overlay__point');
  const initial = await workspaceDocument(page, "picture:8");
  await studio.getByRole("button", { name: "Line", exact: true }).click();
  await clickPictureCell(studio, 20, 20);
  await clickPictureCell(studio, 40, 20);
  await page.keyboard.press("Enter");
  await expect.poll(() => workspaceDocument(page, "picture:8")).not.toBe(initial);
  const first = await workspaceDocument(page, "picture:8");

  await clickPictureCell(studio, 30, 30);
  await clickPictureCell(studio, 50, 30);
  await expect(points).toHaveCount(2);
  await studio.locator(".studio__stage").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(points).toHaveCount(1);
  expect(await workspaceDocument(page, "picture:8")).toBe(first);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(points).toHaveCount(0);
  expect(await workspaceDocument(page, "picture:8")).toBe(first);

  await clickPictureCell(studio, 30, 30);
  await clickPictureCell(studio, 50, 30);
  await expect(points).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(points).toHaveCount(0);
  expect(await workspaceDocument(page, "picture:8")).toBe(first);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => workspaceDocument(page, "picture:8")).toBe(initial);
  await expect(points).toHaveCount(0);
});

test("picture Undo cancels an active item drag before wider history @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await open(page, "part-room:8:picture:8");
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  await studio.getByRole("button", { name: "Line", exact: true }).click();
  await clickPictureCell(studio, 20, 20);
  await clickPictureCell(studio, 40, 20);
  await page.keyboard.press("Enter");
  const initial = await workspaceDocument(page, "picture:8");
  await studio.getByRole("button", { name: "Select", exact: true }).click();
  await clickPictureCell(studio, 30, 20);
  const from = await picturePoint(studio, 30, 20);
  const to = await picturePoint(studio, 36, 27);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 3 });
  await page.keyboard.press("ControlOrMeta+z");
  await page.mouse.up();
  expect(await workspaceDocument(page, "picture:8")).toBe(initial);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => workspaceDocument(page, "picture:8")).not.toBe(initial);
});

test("external studio updates cancel open gestures before wider Undo @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await open(page, "part-room:8:picture:8");
  const picture = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(picture).toBeVisible();
  const points = picture.locator('.studio-pane[data-layer="visual"] .tool-overlay__point');
  await picture.getByRole("button", { name: "Line", exact: true }).click();
  await clickPictureCell(picture, 20, 20);
  await clickPictureCell(picture, 40, 20);
  await page.keyboard.press("Enter");
  await clickPictureCell(picture, 30, 30);
  await expect(points).toHaveCount(1);
  await page.evaluate(() => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    probe.__AGI_PROJECT__.getSession().drafts().undo();
  });
  await expect(points).toHaveCount(0);

  await open(page, "part-view:8");
  const view = page.getByTestId("view-studio").filter({ visible: true });
  await expect(view).toBeVisible();
  const initial = await openViewBytes(page);
  await view.getByTestId("view-stage").focus();
  await page.keyboard.press("b");
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await expect.poll(() => openViewBytes(page)).not.toBe(initial);
  await view.getByTestId("view-stage").focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("view-pen-down")).toBeVisible();
  await page.evaluate(() => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    probe.__AGI_PROJECT__.getSession().drafts().undo();
  });
  await expect(page.getByTestId("view-pen-down")).toHaveCount(0);
  await expect.poll(() => openViewBytes(page)).toBe(initial);

  await view.getByTestId("view-stage").focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await expect.poll(() => openViewBytes(page)).not.toBe(initial);
  const first = await openViewBytes(page);
  await workspaceUpdated(page);
  await view.getByTestId("view-stage").focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("view-pen-down")).toHaveCount(0);
  expect(await openViewBytes(page)).toBe(first);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))),
  );
  await workspaceSaved(page);
  await expect(page.getByTestId("workspace-redo")).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => openViewBytes(page)).toBe(initial);
  await expect(page.getByTestId("workspace-redo")).toBeEnabled();
});

test("Place hero offers a valid default in an empty room and updates an existing hero @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await open(page, "part-room:1:picture:1");
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("guided-use-current-spot")).toBeVisible();
  await expect(form.getByTestId("guided-pick-spot")).toBeVisible();
  await expect(form.getByRole("button", { name: "Update hero", exact: true })).toBeVisible();
  await expect(form).toContainText("Starting at X 80, Y 140.");
  await shot(page, "place-hero-existing");
  await form.getByRole("button", { name: "Cancel", exact: true }).click();

  await addRoom(page, "Empty cave");
  await clickContextAction(page, "room-action-place-ego");
  await expect(form).toBeVisible();
  await expect(form).toContainText("Put the hero in this room.");
  await expect(form.getByTestId("guided-use-current-spot")).toHaveCount(0);
  await expect(form.getByTestId("guided-pick-spot")).toBeVisible();
  await expect(form.getByRole("button", { name: "Place hero", exact: true })).toBeVisible();
  await expect(form).toContainText(/Starting at X \d+, Y \d+\./);
  await expect(form).not.toContainText("Start position selected");
  await shot(page, "place-hero-empty");
  const spot = /Starting at X (\d+), Y (\d+)\./.exec((await form.textContent()) ?? "");
  expect(spot).not.toBeNull();
  await form.getByRole("button", { name: "Place hero", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  const room = await workspaceDocument(page, "logic:2");
  expect(room).toContain("animate.obj(o0);");
  expect(room).toContain(`position(o0, ${spot![1]}, ${spot![2]});`);
  expect(room).toContain("draw(o0);");
});

test("Place hero reports custom setup once and closes when the tab changes @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await replaceWorkspaceDocument(
    page,
    "logic:1",
    `if (isset(new_room)) {
  assignn(v50, clearing_pic);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  animate.obj(o0);
  load.view(hero_view);
  set.view(o0, hero_view);
  position.v(o0, v51, v52);
  draw(o0);
  player.control();
  accept.input();
}
return;`,
  );
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  const problem = form.getByRole("status").filter({ hasText: "Studio cannot safely change" });
  await expect(problem).toHaveCount(1);
  await expect(problem).toContainText("the hero setup uses variables");
  await expect(problem).not.toContainText("entry block");
  await expect(problem).not.toContainText("literal");
  await expect(page.locator('.workspace-error[role="alert"]')).toHaveCount(0);
  await expect(form.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  await form.getByRole("button", { name: "Update hero", exact: true }).click();
  await expect(form).toBeVisible();
  await expect(
    form.getByRole("status").filter({ hasText: "Studio cannot safely change" }),
  ).toHaveCount(1);
  await expect(page.locator('.workspace-error[role="alert"]')).toHaveCount(0);

  await open(page, "part-room:1:picture:1");
  await expect(form).toHaveCount(0);
});

test("a missed sentence offers Teach or Answer it, never both @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  if ((await textHook(page)).modal) {
    await page.getByTestId("input-line").focus();
    await page.keyboard.press("Enter");
  }
  await open(page, "part-words");
  const words = page.getByTestId("workspace-words-editor");
  await expect(words).toBeVisible();
  const sentence = words.getByRole("textbox", { name: "A sentence a player might type" });
  const typeIt = words.getByRole("button", { name: "Type it in the game ↵", exact: true });
  async function typeMissed(text: string): Promise<ReturnType<typeof words.getByTestId>> {
    await sentence.fill(text);
    await typeIt.click();
    await expect.poll(async () => (await textHook(page)).modal).toBe("print");
    await page.getByTestId("input-line").focus();
    await page.keyboard.press("Enter");
    const row = words.getByTestId("player-sentence").filter({ hasText: text });
    await expect(row).toBeVisible();
    return row;
  }
  const known = await typeMissed("open cottage");
  const unknown = await typeMissed("inspect around");
  await expect(known.getByRole("button", { name: "Answer it", exact: true })).toBeVisible();
  await expect(known.getByRole("button", { name: /Teach / })).toHaveCount(0);
  await expect(
    unknown.getByRole("button", { name: "Teach “inspect”…", exact: true }),
  ).toBeVisible();
  await expect(unknown.getByRole("button", { name: "Answer it", exact: true })).toHaveCount(0);
  await unknown.scrollIntoViewIfNeeded();
  await shot(page, "words-missed-sentence");
});

test("Game State is added and inspected in its tab, with no duplicate sidebar Built-in drawer @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  await open(page, "part-state");
  const state = page.getByTestId("workspace-state");
  await expect(state).toBeVisible();
  await expect(page.getByTestId("parts-list").getByTestId("game-state-builtin")).toHaveCount(0);
  await state.getByTestId("state-builtin").locator("summary").click();
  await expect(state.getByTestId("state-flag-0").first()).toBeVisible();
  await shot(page, "game-state-sidebar-tab");

  await page.getByTestId("workspace-focus").click();
  await state.getByTestId("state-add-flag").click();
  await state.getByTestId("state-add-name").fill("hero_view");
  await state.getByRole("button", { name: "Add flag", exact: true }).click();
  await expect(state.getByTestId("state-add-form").getByRole("alert")).toHaveText(
    "That name is taken.",
  );
  await state.getByTestId("state-add-name").fill("found_key");
  await state.getByRole("button", { name: "Add flag", exact: true }).click();
  const row = state.getByTestId("state-flag-16");
  await expect(row).toBeVisible();
  await expect(row).toContainText("found_key");
  await expect(row.locator(".workspace-state__value")).toHaveText("0");
  await state.getByTestId("state-add-variable").click();
  await state.getByTestId("state-add-name").fill("keys_carried");
  await state.getByRole("button", { name: "Add variable", exact: true }).click();
  const variable = state.getByTestId("state-variable-27");
  await expect(variable).toBeVisible();
  await expect(variable).toContainText("keys_carried");
  await expect(variable.locator(".workspace-state__value")).toHaveText("0");
  await expect(state).not.toContainText("beside Game state");
  await expect(page.locator('.workspace-error[role="alert"]')).toHaveCount(0);
});

test("renumbering an unreferenced VIEW can restart instead of asking forever @webkit-desktop", async ({
  page,
}) => {
  await start(page);
  expect(await session(page)).toBe(true);
  await page.evaluate(async () => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const project = probe.__AGI_PROJECT__.getSession();
    const capture = project.model.capture();
    const result = await project.submit({
      proposal: project.model.propose(capture, "Add spare VIEW", [
        { key: "view:1", content: capture.read("view:0")!.content },
      ]),
      label: "Add spare VIEW",
      origin: "view",
      author: "creator",
    });
    if (result.status !== "committed") throw new Error(result.status);
  });
  await open(page, "part-view:1");
  await page.getByTestId("context-more-actions").click();
  await page.getByRole("menuitem", { name: "Change number…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Change number", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Number", { exact: true }).fill("2");
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  const restart = dialog.getByRole("button", { name: "Update and restart", exact: true });
  await expect(restart).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("This change removes VIEW 1");
  await expect(dialog.getByRole("alert")).toContainText("Choose Update and restart.");
  await restart.click();
  await expect(dialog).toBeHidden();
  await workspaceSaved(page);
  await expect(page.getByTestId("project-tab-view:2")).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
        return probe.__AGI_PROJECT__.getSession().workingSnapshot().keys.includes("view:2");
      }),
    )
    .toBe(true);
});
