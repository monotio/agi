import { test, expect, reviewShot } from "./test.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import type { Page } from "@playwright/test";
import type { WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import {
  isolateStorage,
  editFromCard,
  savedGameCard,
  workspaceUpdated,
  textHook,
} from "./engineProbe.ts";
import {
  clickContextAction,
  focusWorkspaceLogic,
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  runningWorkspaceDocument,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

async function start(page: Page) {
  await isolateStorage(page);
  await page.goto("/");
  await page.evaluate(async () => {
    const { prepareLocalProject } = await import("/src/project/localProject.ts");
    await prepareLocalProject({ title: "Sunny clearing", kind: "starter" }).save();
  });
  await page.reload();
  await editFromCard(page, savedGameCard(page, "Sunny clearing"));
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
  await expect(page.getByTestId("workspace-context")).toBeVisible();
}

test("visual actions keep exact controls and preview their LOGIC", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  const startX = (await textHook(page)).egoX;
  await page.keyboard.press("Control+`");
  await page.keyboard.down("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(startX + 6);
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const probe = (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } })
          .__AGI_PROJECT__;
        return (await probe.query("state"))?.egoDirection;
      }),
    )
    .toBe(0);
  const position = await page.evaluate(() =>
    (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } }).__AGI_PROJECT__.query(
      "state",
    ),
  );
  expect(position).not.toBeNull();
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await expect(form.getByRole("button", { name: "Use current spot", exact: true })).toBeVisible();
  await expect(form.getByRole("button", { name: "Pick spot in game", exact: true })).toBeVisible();
  await form.getByRole("button", { name: "Use current spot", exact: true }).click();
  await form.getByText("Show code", { exact: true }).click();
  const code = form.getByTestId("guided-code-preview");
  await expect(code).toBeVisible();
  await expect(code).toContainText(`position(o0, ${position!.egoX}, ${position!.egoY})`);
  await expect(form.getByLabel("X", { exact: true })).toBeHidden();
  await form.getByText("Exact numbers", { exact: true }).click();
  await form.getByLabel("X", { exact: true }).fill("90");
  await form.getByLabel("Y", { exact: true }).fill("140");
  await expect(code).toContainText("position(o0, 90, 140)");
});

test("responses check the whole sentence and show a live game message", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await clickContextAction(page, "room-action-response");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await form.getByLabel("When the player types…", { exact: true }).fill("look at sun");
  await form.getByLabel("The game says…", { exact: true }).fill("The sun shines.");
  const check = form.getByTestId("guided-parser-check");
  await expect(check).toBeVisible();
  await expect(check).toContainText("look at sun");
  await expect(check).toContainText("look sun");
  await expect(form.getByRole("img", { name: "Game message preview" })).toBeVisible();
  const code = form.getByTestId("guided-code-preview");
  await form.getByText("Show code", { exact: true }).click();
  await expect(code).toBeVisible();
  await expect(code).toContainText('said("look", "sun")');
  await form.getByRole("button", { name: "Also answer inspect sun", exact: true }).click();
  await expect(code).toContainText('said("inspect", "sun")');
  await form.getByLabel("When the player types…", { exact: true }).fill("look at moon");
  await expect(code).not.toContainText('said("inspect", "sun")');
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('print("The sun shines.")');
});

test("Tab goes from the sentence to its reply, and only a looking sentence offers another", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await clickContextAction(page, "room-action-response");
  const form = page.getByTestId("workspace-guided-form");
  const command = form.getByLabel("When the player types…", { exact: true });
  const reply = form.getByLabel("The game says…", { exact: true });
  const also = form.getByRole("button", { name: /^Also answer / });
  await expect(command).toBeFocused();
  await page.keyboard.type("look at key");
  await expect(also).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(reply).toBeFocused();
  await page.keyboard.type("A small key.");
  await expect(reply).toHaveValue("A small key.");
  await page.keyboard.press("Tab");
  await expect(also).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("also-answer.png"), scale: "css" });

  await command.fill("take key");
  await expect(form.getByTestId("guided-parser-check")).toContainText("Answers: take key");
  await expect(also).toBeHidden();
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  const logic = await workspaceDocument(page, "logic:1");
  expect(logic).toContain('said("take", "key")');
  expect(logic).toContain('print("A small key.")');
  expect(logic).not.toContain("examine");
});

test("after Add the form is empty; closed without Add it keeps what you typed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  const form = page.getByTestId("workspace-guided-form");
  const command = form.getByLabel("When the player types…", { exact: true });
  const reply = form.getByLabel("The game says…", { exact: true });
  await clickContextAction(page, "room-action-response");
  await command.fill("hello dragon");
  await reply.fill("The dragon nods.");
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await clickContextAction(page, "room-action-response");
  await expect(command).toHaveValue("hello dragon");
  await expect(reply).toHaveValue("The dragon nods.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await clickContextAction(page, "room-action-response");
  await expect(command).toHaveValue("");
  await expect(reply).toHaveValue("");
  await expect(command).toBeFocused();
  await page.keyboard.type("take key");
  await page.keyboard.press("Tab");
  await page.keyboard.type("You take it.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  expect(await workspaceDocument(page, "logic:1")).toContain(
    'if (said("take", "key")) {\n  print("You take it.");\n}',
  );
  await clickContextAction(page, "room-action-play-sound");
  await expect(command).toHaveValue("");
});

test("Add reads the LOGIC as typed, not its first keystroke", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  // A lone slash cannot build; the comment it grows into can.
  await page.keyboard.type("/");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toMatch(/\n\/$/);
  await page.keyboard.type("/ My first comment");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toMatch(/\n\/\/ My first comment$/);
  await clickContextAction(page, "room-action-response");
  const form = page.getByTestId("workspace-guided-form");
  await form.getByLabel("When the player types…", { exact: true }).fill("take key");
  await form.getByLabel("The game says…", { exact: true }).fill("You take it.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  const logic = await workspaceDocument(page, "logic:1");
  expect(logic).toContain("// My first comment");
  expect(logic).toContain('print("You take it.")');
});

test("Add works while another LOGIC is half typed, and waits with it for Update", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  const other = await workspaceDocument(page, "logic:255");
  await replaceWorkspaceDocument(page, "logic:255", `${other}\nif (`, false);
  await openWorkspaceLogic(page, 1);
  await clickContextAction(page, "room-action-response");
  const form = page.getByTestId("workspace-guided-form");
  await form.getByLabel("When the player types…", { exact: true }).fill("take key");
  await form.getByLabel("The game says…", { exact: true }).fill("You take it.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  const answer = 'print("You take it.")';
  expect(await workspaceDocument(page, "logic:1")).toContain(answer);
  expect(await workspaceDocument(page, "logic:255")).toBe(`${other}\nif (`);

  // Update says what is wrong in the other LOGIC, and takes both once it is finished.
  await page.getByTestId("workspace-update").click();
  await expect(
    page.getByText("LOGIC 255 has errors. Fix them to update the game.").first(),
  ).toBeVisible();
  expect(await runningWorkspaceDocument(page, "logic:1")).not.toContain(answer);
  await replaceWorkspaceDocument(page, "logic:255", `${other}\n`);
  expect(await runningWorkspaceDocument(page, "logic:1")).toContain(answer);
});

test("WORDS teaches a new thing and its sentence reply in one Undo", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  const beforeWords = await workspaceDocument(page, "words");
  const beforeLogic = await workspaceDocument(page, "logic:1");
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor").filter({ visible: true });
  await expect(words).toBeVisible();
  await words.getByLabel("A sentence a player might type").fill("look at sun");
  await words.getByRole("button", { name: "Teach “sun”…", exact: true }).click();
  const teach = words.getByRole("form", { name: "Teach sun", exact: true });
  await expect(teach).toBeVisible();
  await expect(teach.getByLabel("A new thing", { exact: true })).toBeChecked();
  await teach.getByLabel("The game says…", { exact: true }).fill("The sun shines.");
  await teach.getByRole("button", { name: "Add", exact: true }).click();
  await expect(teach).toBeHidden();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('said("look", "sun")');
  await page.getByTestId("workspace-undo").click();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "words")).toBe(beforeWords);
  expect(await workspaceDocument(page, "logic:1")).toBe(beforeLogic);
});

test("sound recipes explain and audition before adding a new sentence trigger", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await clickContextAction(page, "room-action-play-sound");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await form.getByLabel("When the player types…", { exact: true }).fill("ring the bell");
  const recipes = form.getByRole("group", { name: "New sound from a recipe", exact: true });
  await expect(recipes).toBeVisible();
  await expect(recipes.getByRole("button", { name: "Play Discovery", exact: true })).toBeVisible();
  await recipes.getByRole("button", { name: "Play Discovery", exact: true }).click();
  const discovery = recipes.getByRole("button", { name: "Discovery", exact: true });
  await discovery.click();
  const danger = recipes.getByRole("button", { name: "Danger", exact: true });
  await expect(discovery).toBeVisible();
  await expect(danger).toBeVisible();
  await expect
    .poll(async () => {
      const selectedBorder = await discovery.evaluate(
        (button) => getComputedStyle(button).borderTopColor,
      );
      return (
        selectedBorder !==
        (await danger.evaluate((button) => getComputedStyle(button).borderTopColor))
      );
    })
    .toBe(true);
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('said("ring", "bell")');
});

test("Place hero starts with the room’s current VIEW", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await page.evaluate(async () => {
    const session = (
      window as unknown as {
        __AGI_PROJECT__: {
          getSession(): ProjectSession;
        };
      }
    ).__AGI_PROJECT__.getSession();
    const base = session.model.capture();
    const bindings = JSON.parse(base.read("bindings")!.content as string);
    bindings.hero_view.num = 3;
    await session.submit({
      proposal: session.model.propose(base, "Change hero VIEW", [
        { key: "bindings", content: JSON.stringify(bindings) },
        { key: "view:3", content: base.read("view:0")!.content },
      ]),
      label: "Change hero VIEW",
      author: "creator",
      origin: "view",
    });
  });
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await form.getByText("Exact numbers", { exact: true }).click();
  await expect(form.getByLabel("VIEW", { exact: true })).toHaveValue("3");
});

test("Door starts with its own coordinates and waits for a box and destination", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await clickContextAction(page, "room-action-place-ego");
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await form.getByText("Exact numbers", { exact: true }).click();
  await form.getByLabel("X", { exact: true }).fill("150");
  await form.getByLabel("Y", { exact: true }).fill("160");
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  await clickContextAction(page, "room-action-door");
  const placement = page.getByTestId("guided-placement");
  await expect(placement).toBeVisible();
  await placement.press("Escape");
  await expect(placement).toBeHidden();
  await expect(form).toBeVisible();
  await expect(form.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await form.getByText("Exact numbers", { exact: true }).click();
  await expect(form.getByLabel("X", { exact: true })).toHaveValue("80");
  await expect(form.getByLabel("Y", { exact: true })).toHaveValue("140");
  await form.getByLabel("Destination ROOM", { exact: true }).fill("1");
  await form.getByLabel("Right", { exact: true }).fill("120");
  await expect(form.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await expect(
    form.getByRole("status").filter({ hasText: "Choose another room for this door." }),
  ).toBeVisible();
  await form.getByLabel("Destination ROOM", { exact: true }).fill("2");
  await expect(form.getByRole("button", { name: "Add", exact: true })).toBeEnabled();
  await form.getByLabel("Destination ROOM", { exact: true }).fill("");
  await expect(form.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
});

test("unknown play sentences open Answer and Players tried teaches beside its row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  const input = page.getByTestId("input-line");
  await input.focus();
  await page.keyboard.type("look at moon");
  await page.keyboard.press("Enter");
  const teachThis = page.getByRole("button", {
    name: "Teach this",
    exact: true,
    includeHidden: true,
  });
  await expect(teachThis).toBeVisible();
  for (const [width, height] of [
    [1063, 815],
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await teachThis.evaluate((button) => {
      button.style.visibility = "hidden";
    });
    await page.screenshot({
      path: test.info().outputPath(`teach-this-${width}-before.png`),
      scale: "css",
    });
    await teachThis.evaluate((button) => {
      button.style.visibility = "";
    });
    await page.screenshot({
      path: test.info().outputPath(`teach-this-${width}-after.png`),
      scale: "css",
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await teachThis.click();
  const form = page.getByTestId("workspace-guided-form");
  await expect(form).toBeVisible();
  await expect(form.getByLabel("When the player types…", { exact: true })).toHaveValue(
    "look at moon",
  );
  await form.getByRole("button", { name: "Cancel", exact: true }).click();
  // A restarted game has missed no sentence yet. Players tried keeps the list.
  await page.getByTestId("workspace-update").click();
  await expect(teachThis).toHaveCount(0);
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor").filter({ visible: true });
  await expect(words).toBeVisible();
  await words.getByLabel("A sentence a player might type").fill("look at tree");
  const row = words.getByTestId("player-sentence").filter({ hasText: "look at moon" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Teach “moon”…", exact: true }).click();
  const anyTeach = words.getByRole("form", { name: "Teach moon", exact: true });
  await expect(anyTeach).toBeVisible();
  for (const [width, height] of [
    [1063, 815],
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    if (width === 390) {
      const part = page.getByTestId("part-words");
      if (!(await part.isVisible())) await page.getByTestId("workspace-parts").click();
      await part.click();
    }
    await expect(anyTeach).toBeVisible();
    await anyTeach.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`teach-row-${width}.png`), scale: "css" });
  }
  const teach = row.getByRole("form", { name: "Teach moon", exact: true });
  await expect(teach).toBeVisible();
  await expect(teach.getByLabel("When the player types…", { exact: true })).toHaveValue(
    "look at moon",
  );
  await expect(words.getByLabel("A sentence a player might type")).toHaveValue("look at tree");
});

test("Answer it opens the form with the cursor in the answer", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor");
  await words.getByRole("textbox", { name: "A sentence a player might type" }).fill("open cottage");
  await words.getByRole("button", { name: "Answer it", exact: true }).first().click();
  const form = page.getByTestId("workspace-guided-form");
  const sentence = form.getByLabel("When the player types…", { exact: true });
  await expect(sentence).toHaveValue("open cottage");
  await expect(form.getByLabel("The game says…", { exact: true })).toBeFocused();
  await reviewShot(page, "answer-it");
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
});

test("a Door chosen on the game starts there from any editor", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  await page.getByTestId("part-view:0").click();
  await expect(page.getByTestId("view-canvas")).toBeVisible();
  await page.locator(".screen").click({ button: "right" });
  const menu = page.getByTestId("game-room-menu");
  await menu.getByRole("menuitem", { name: "Door", exact: true }).click();
  await expect(page.getByTestId("guided-placement")).toContainText(
    "Drag a box where the hero leaves",
  );
});

test("after Add LOGIC shows the new lines and marks them", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await start(page);
  const form = page.getByTestId("workspace-guided-form");
  const logic = page.getByTestId("workspace-logic-editor");
  const marks = logic.locator(".workspace-added-line");
  await clickContextAction(page, "room-action-response");
  await page.keyboard.type("hello dragon");
  await form.getByLabel("The game says…", { exact: true }).fill("The dragon nods.");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(logic.locator(".view-line", { hasText: "The dragon nods." })).toBeInViewport();
  await expect(marks).toHaveCount(3);
  await reviewShot(page, "added-lines");

  // LOGIC can show the lines late, over a form that is open by then: it takes no typing.
  await expect(logic.locator(":focus")).toHaveCount(0);
  await logic.locator(".view-line", { hasText: "The dragon nods." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(marks, "an edit ends the mark").toHaveCount(0);
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('if (said("hello", "dragon")) {');
});
