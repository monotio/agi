import { test, expect, reviewShot } from "./test.ts";
import {
  enterCreateMode,
  isolateStorage,
  playFromCreate,
  textHook,
  waitForCycles,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import type { Page } from "@playwright/test";
import {
  findWorkspaceLogic,
  openParts,
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  runningWorkspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

async function starterLogic(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  const show = page.getByTestId("workspace-show-game");
  if (await show.isVisible()) await show.click();
  await openParts(page);
  await page.getByTestId("part-room:1:logic").click();
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
}
async function breakpoint(page: Page): Promise<void> {
  const editor = page.getByTestId("workspace-logic-editor");
  await findWorkspaceLogic(page, "assignn(v50, clearing_pic)");
  await page.keyboard.press("F9");
  await expect(editor.locator(".workspace-breakpoint")).toHaveCount(1);
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`one run control pauses at an armed breakpoint at ${width}${width === 1440 ? " @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await starterLogic(page);
    const context = page.getByTestId("workspace-context");
    await expect(context.getByRole("button", { name: /^(?:▶ )?Play |^Debug / })).toHaveCount(0);
    await expect(context.getByRole("group", { name: "Debug controls" })).toHaveCount(0);
    // The icon names the action; the visible text is the room, never a verb.
    await expect(page.getByTestId("workspace-update")).toHaveText(
      /^(?!Update|Restart|Play|Debug)\S/,
    );
    await reviewShot(page, `run-logic-${width}`);
    await breakpoint(page);
    await page.getByTestId("workspace-update").click();
    await expect(page.getByTestId("workspace-debug-status")).toHaveText(
      "Paused at first_room · LOGIC 1, line 3",
    );
    await expect(context.getByTestId("debug-stop")).toBeVisible();
    await expect(page.locator(".workspace-stopped-line").first()).toBeVisible();
    await reviewShot(page, `run-paused-${width}`);
    await page.keyboard.press("ControlOrMeta+Shift+p");
    await expect(page.getByRole("option", { name: /^Continue F5$/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+F5");
    await expect(context.getByRole("group", { name: "Debug controls" })).toHaveCount(0);
  });
}

test("F5 uses the top action; disabling breakpoints persists and passes them @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starterLogic(page);
  await breakpoint(page);
  await page.keyboard.press("ControlOrMeta+Shift+p");
  const label = await page.getByTestId("workspace-update").getAttribute("aria-label");
  await expect(page.getByRole("option", { name: `${label} F5`, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("F5");
  await expect(page.getByTestId("workspace-debug-status")).toHaveText(
    "Paused at first_room · LOGIC 1, line 3",
  );
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitemcheckbox", { name: "Disable breakpoints", exact: true }).click();
  await page.getByTestId("workspace-update").click();
  const before = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(before);
  await expect(page.getByTestId("workspace-debug-status")).toHaveCount(0);
  await page.reload();
  await waitForRoom(page, 1);
  await page.getByTestId("workspace-update-menu").click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Disable breakpoints", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await page.getByTestId("part-room:1:logic").click();
  await expect(
    page.getByTestId("workspace-logic-editor").locator(".workspace-breakpoint"),
  ).toHaveCount(1);
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitemcheckbox", { name: "Disable breakpoints", exact: true }).click();
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-debug-status")).toHaveText(
    "Paused at first_room · LOGIC 1, line 3",
  );
  await page.getByTestId("part-debug:breakpoints").click();
  await page.getByRole("switch", { name: "Disable breakpoints", exact: true }).check();
  await expect(
    page.getByRole("switch", { name: "Disable breakpoints", exact: true }),
  ).toBeChecked();
});

test("Update and every built-in Launch keep breakpoints on the replacement run", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starterLogic(page);
  await breakpoint(page);
  async function runTop(): Promise<void> {
    await page.evaluate(() => {
      const host = window as unknown as {
        __AGI_PROJECT__: { getWorker(): Worker };
        stoppedEpoch: number;
      };
      host.stoppedEpoch = 0;
      const worker = host.__AGI_PROJECT__.getWorker();
      const stopped = (event: MessageEvent) => {
        if (event.data.type !== "debugStopped") return;
        worker.removeEventListener("message", stopped);
        if (event.data.reasons.some((reason: { kind: string }) => reason.kind === "breakpoint"))
          host.stoppedEpoch = event.data.epoch;
      };
      worker.addEventListener("message", stopped);
    });
    await page.getByTestId("workspace-update").click();
    await expect(page.getByTestId("workspace-update")).toBeEnabled();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { stoppedEpoch: number }).stoppedEpoch))
      .toBeGreaterThan(0);
    await expect(page.getByTestId("workspace-debug-status")).toHaveText(
      "Paused at first_room · LOGIC 1, line 3",
    );
  }
  await runTop();
  const source = await page.evaluate(
    () =>
      (
        window as unknown as {
          __AGI_PROJECT__: {
            getSession(): { model: { capture(): { read(key: string): { content: string } } } };
          };
        }
      ).__AGI_PROJECT__
        .getSession()
        .model.capture()
        .read("logic:1").content,
  );
  await page.getByTestId("workspace-logic-editor").locator("textarea.inputarea").focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(source.replace("set.horizon(74)", "set.horizon(75)"));
  await expect(page.getByTestId("workspace-update")).toHaveAccessibleName(
    "Update and restart Meadow",
  );
  await runTop();
  await expect(page.getByRole("button", { name: "Show running source", exact: true })).toHaveCount(
    0,
  );
  for (const choice of ["From the beginning", "From my game", "Carry over"]) {
    await page.getByTestId("workspace-update-menu").click();
    await page.getByRole("menuitem", { name: choice, exact: true }).click();
    if (choice === "From my game") {
      await page.getByTestId("workspace-logic-editor").locator("textarea.inputarea").focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(source.replace("set.horizon(74)", "set.horizon(76)"));
      await expect(page.getByTestId("workspace-update")).toHaveAccessibleName(
        "Update and return to my game",
      );
    }
    await runTop();
  }
});

test("a new breakpoint pauses the game that is running, without a restart", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starterLogic(page);
  const editor = page.getByTestId("workspace-logic-editor");
  const status = page.getByTestId("workspace-debug-status");
  const cycles = async () => (await textHook(page)).cycle;
  const closeMessage = async () => {
    await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();
    await page.keyboard.press("Control+`");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  };
  await findWorkspaceLogic(page, 'print("You stand');
  await page.keyboard.press("F9");
  await expect(editor.locator(".workspace-breakpoint")).toHaveCount(1);
  // The dot shows at once. The list says when the game has the breakpoint too.
  await page.getByTestId("part-debug:breakpoints").click();
  await expect(
    page.getByTestId("workspace-debug-panel").filter({ visible: true }).getByText("Bound"),
  ).toBeVisible();
  await page.keyboard.press("Control+`");
  await page.keyboard.type("look");
  await page.keyboard.press("Enter");
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
  await reviewShot(page, "breakpoint-running-game");
  await page
    .getByTestId("workspace-context")
    .getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(status).toHaveCount(0);
  await closeMessage();
  // Typing in the LOGIC keeps the dot beside its line.
  const source = await runningWorkspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(page, "logic:1", `${source}// One more line.\n`, false);
  await expect(page.getByTestId("workspace-pending")).toBeVisible();
  await expect(editor.locator(".workspace-breakpoint")).toHaveCount(1);
  const before = await cycles();
  await expect.poll(cycles).toBeGreaterThan(before);
  // One set in the edited LOGIC works from the Update that brings its lines.
  await findWorkspaceLogic(page, "assignv(hero_previous_direction");
  await page.keyboard.press("F9");
  await expect(editor.locator(".workspace-breakpoint")).toHaveCount(2);
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitem", { name: "Update and keep playing", exact: true }).click();
  await expect(page.getByTestId("workspace-pending")).toBeHidden();
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
});

/** This line runs in every cycle, so its breakpoint stops the running game at once. */
async function stopEveryCycle(page: Page): Promise<void> {
  await findWorkspaceLogic(page, "get.posn(o0");
  await page.keyboard.press("F9");
  await expect(page.getByTestId("workspace-debug-status")).toContainText(
    "Paused at first_room · LOGIC 1",
  );
}

test("a breakpoint lets Play go on, and stops the game again back in Create @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starterLogic(page);
  const status = page.getByTestId("workspace-debug-status");
  await stopEveryCycle(page);
  await playFromCreate(page);
  await waitForCycles(page, 5);
  await enterCreateMode(page);
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
  await page.getByTestId("project-tab-logic:1").click();
  await expect(
    page.getByTestId("workspace-logic-editor").locator(".workspace-breakpoint"),
  ).toHaveCount(1);
  await reviewShot(page, "breakpoint-back-in-create");
});

test("a reloaded game stops at its breakpoint, or plays on and is recorded while they are disabled", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starterLogic(page);
  const status = page.getByTestId("workspace-debug-status");
  const disable = page.getByRole("menuitemcheckbox", { name: "Disable breakpoints", exact: true });
  await stopEveryCycle(page);
  await page.reload();
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
  await reviewShot(page, "breakpoint-after-reload");
  await page.getByTestId("workspace-update-menu").click();
  await disable.click();
  await page
    .getByTestId("workspace-context")
    .getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(status).toHaveCount(0);
  await page.reload();
  await waitForRoom(page, 1);
  const from = (await textHook(page)).cycle;
  await waitForCycles(page, 10);
  // Closing the timeline's recording tells how far it reaches; without one there is no end.
  const recorded = await page.evaluate(async () => {
    const project = (
      window as unknown as {
        __AGI_PROJECT__: { getWorker(): Worker; query(type: "historyEnd"): Promise<unknown> };
      }
    ).__AGI_PROJECT__;
    let end = 0;
    project.getWorker().addEventListener("message", ({ data }: MessageEvent) => {
      if (data.type === "historyBatch") end = data.batch.end?.cycle ?? end;
    });
    await project.query("historyEnd");
    return end;
  });
  expect(recorded).toBeGreaterThanOrEqual(from + 10);
  await expect(status).toHaveCount(0);
  await page.getByTestId("workspace-update-menu").click();
  await expect(disable).toHaveAttribute("aria-checked", "true");
  await disable.click();
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
});

test("breakpoints go along when a catalog game becomes your own copy", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  const editor = await openWorkspaceLogic(page);
  const dots = editor.locator(".workspace-breakpoint");
  // A line that runs only after LOOK PLAQUE, so the game plays on.
  await findWorkspaceLogic(page, "print(22)");
  await page.keyboard.press("F9");
  await expect(dots).toHaveCount(1);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(" // Mine.");
  await workspaceSaved(page);
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitem", { name: "Update and keep playing", exact: true }).click();
  await expect(page.getByTestId("play-origin")).toHaveText("Your copy of Adventure Department");
  await workspaceSaved(page);
  await page.reload();
  await expect(page.getByTestId("play-origin")).toHaveText("Your copy of Adventure Department");
  await openWorkspaceLogic(page);
  await findWorkspaceLogic(page, "print(22)");
  await reviewShot(page, "breakpoint-own-copy");
  await expect(dots).toHaveCount(1);
});

test("the dots are grey rings while breakpoints are disabled, and red once they work again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starterLogic(page);
  const dots = page.getByTestId("workspace-logic-editor").locator(".workspace-breakpoint");
  const status = page.getByTestId("workspace-debug-status");
  const look = () =>
    dots.evaluateAll((all) =>
      all.map((dot) => {
        const { backgroundColor, boxShadow } = getComputedStyle(dot);
        return { filled: backgroundColor !== "rgba(0, 0, 0, 0)", ring: boxShadow !== "none" };
      }),
    );
  const red = { filled: true, ring: false };
  const grey = { filled: false, ring: true };
  async function disable(): Promise<void> {
    await page.getByTestId("workspace-update-menu").click();
    await page.getByRole("menuitemcheckbox", { name: "Disable breakpoints", exact: true }).click();
  }
  await breakpoint(page);
  await expect.poll(look).toEqual([red]);
  await reviewShot(page, "breakpoint-dots-on");
  await disable();
  await expect.poll(look).toEqual([grey]);
  // One set meanwhile is grey too, and a click still clears it.
  await findWorkspaceLogic(page, "get.posn(o0");
  await page.keyboard.press("F9");
  await expect.poll(look).toEqual([grey, grey]);
  await reviewShot(page, "breakpoint-dots-off");
  const tops = await dots.evaluateAll((all) => all.map((dot) => dot.getBoundingClientRect().top));
  const upper = dots.nth(tops.indexOf(Math.min(...tops)));
  await upper.hover();
  await expect(
    page.getByText("Breakpoints are disabled. The game runs past this line."),
  ).toBeVisible();
  await upper.click();
  await expect(dots).toHaveCount(1);
  await page.reload();
  await waitForRoom(page, 1);
  await page.getByTestId("part-room:1:logic").click();
  await expect.poll(look).toEqual([grey]);
  await expect(status).toHaveCount(0);
  await disable();
  await expect.poll(look).toEqual([red]);
  await expect(status).toContainText("Paused at first_room · LOGIC 1");
});

test("F9 anywhere on a line stops the game at it, or at the next line that runs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starterLogic(page);
  const editor = page.getByTestId("workspace-logic-editor");
  const status = page.getByTestId("workspace-debug-status");
  const dots = editor.locator(".workspace-breakpoint");
  const lines = (await runningWorkspaceDocument(page, "logic:1")).split("\n");
  const lineOf = (text: string) => lines.findIndex((line) => line.includes(text)) + 1;
  // This line runs in every cycle.
  await findWorkspaceLogic(page, "get.posn(o0");
  await page.keyboard.press("End");
  await page.keyboard.press("F9");
  await expect(status).toHaveText(`Paused at first_room · LOGIC 1, line ${lineOf("get.posn(o0")}`);
  await findWorkspaceLogic(page, "get.posn(o0");
  await page.keyboard.press("F9");
  await expect(dots).toHaveCount(0);
  await page.getByTestId("debug-stop").click();
  await expect(status).toHaveCount(0);
  // Nothing runs on a comment, so the dot goes to the line below it.
  await findWorkspaceLogic(page, "// Reply to the commands");
  await page.keyboard.press("F9");
  await expect(status).toHaveText(
    `Paused at first_room · LOGIC 1, line ${lineOf("// Reply to the commands") + 1}`,
  );
  await expect(dots).toHaveCount(1);
  await reviewShot(page, "breakpoint-below-comment");
});
