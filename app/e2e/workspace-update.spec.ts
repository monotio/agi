import { readFile } from "node:fs/promises";
import { DEADLINES } from "./deadlines.ts";
import type { Page } from "@playwright/test";
import { readInventoryObjects } from "../../src/authoring/inventory.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import { test, expect, reviewShot } from "./test.ts";
import {
  downloadFromSettings,
  isolateStorage,
  waitForRoom,
  waitForGameInput,
  waitForCycles,
  workspaceSaved,
  textHook,
} from "./engineProbe.ts";
import { open, start } from "./pictureWorkspaceShared.ts";
import {
  openWorkspaceLogic,
  projectOpen,
  replaceWorkspaceDocument,
  runningWorkspaceDocument,
} from "./workspaceShared.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";

async function starter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Update proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page.getByTestId("parts-list")).toBeVisible({ timeout: DEADLINES.project });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession | null } }
          ).__AGI_PROJECT__.getSession() !== null,
      ),
    )
    .toBe(true);
  // The session can trail the first room on a slow engine; callers read it
  // directly, so wait it out here.
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).not.toBe("");
}
async function commits(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }).__AGI_PROJECT__
        .getSession()
        .history.capture().commits.length,
  );
}

test("the approved Update game storyboard replaces per-edit patching", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const before = await runningWorkspaceDocument(page, "logic:1");
  const history = await commits(page);
  const changed = `${before}\n// Waiting for Update\n`;
  await replaceWorkspaceDocument(page, "logic:1", changed, false);
  await expect(page.getByTestId("workspace-pending")).toBeVisible();
  await expect(page.getByTestId("workspace-pending")).toHaveText("1 pending");
  await expect(page.getByTestId("part-room:1:logic").getByLabel("Pending change")).toBeVisible();
  await workspaceSaved(page);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
  expect(await commits(page)).toBe(history);
  const cycle = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.getByTestId("workspace-update")).toBeVisible();
  await expect(page.getByTestId("workspace-pending")).toBeVisible();
  await page.getByTestId("workspace-update").click();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(changed);
  expect(await commits(page)).toBe(history + 1);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  await page.getByTestId("workspace-undo").click();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(before);
});

test("invalid drafts report a problem and discard restores the editor @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const before = await runningWorkspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(page, "logic:1", "if (", false);
  await expect(page.getByTestId("workspace-update")).toBeVisible();
  await expect(page.getByTestId("workspace-update")).toHaveAccessibleName("Update");
  await expect(page.locator(".workspace-build-error")).toBeHidden();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator(".workspace-build-error")).toHaveCount(1);
  await expect(page.locator(".workspace-build-error")).toContainText(
    "LOGIC 1 has errors. Fix them to update the game.",
  );
  await expect(page.getByTestId("workspace-update")).toBeVisible();
  await expect(page.getByTestId("workspace-update")).toHaveAccessibleName("Update");
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
  await page.getByTestId("workspace-update").click();
  await expect(page.locator(".workspace-build-error")).toHaveCount(1);
  await expect(page.getByTestId("workspace-problems")).toBeHidden();
  await page.getByRole("button", { name: "Go to error", exact: true }).click();
  await expect(page.getByTestId("workspace-logic-editor").locator("textarea")).toBeFocused();
  await page.getByTestId("workspace-update-menu").click();
  // Undo brings the edit back, so nothing is asked.
  await page.getByRole("menuitem", { name: "Discard changes", exact: true }).click();
  await expect(page.getByTestId("workspace-updated")).toHaveText("Changes discarded · Undo");
  await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
  await expect(page.getByTestId("workspace-pending")).toBeHidden();
  const lines = page.getByTestId("workspace-logic-editor").locator(".view-lines");
  await expect(lines).toBeVisible();
  await expect(lines).toContainText("draw.pic");
  await page.getByRole("button", { name: "Undo change", exact: true }).click();
  await expect(page.getByTestId("workspace-pending")).toHaveText("1 pending");
  await expect(lines).toHaveText("if (");
});

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`one Undo brings discarded edits back on every part at ${width}${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await starter(page);
    const source = await runningWorkspaceDocument(page, "logic:1");
    const read = (key: string) =>
      page.evaluate((key) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const content = session.workingSnapshot().read(key)?.content;
        return content === undefined ? null : String(content);
      }, key);
    const parts = async () => {
      if (!(await page.getByTestId("parts-list").isVisible()))
        await page.getByTestId("workspace-parts").click();
    };
    const picture = await read("picture:1");
    await parts();
    await page
      .getByTestId("part-room:1:picture:1")
      .locator("..")
      .getByRole("button", { name: /^Actions for / })
      .click();
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect.poll(() => read("picture:1")).toBeNull();
    await parts();
    await page.getByTestId("part-notes").click();
    const notes = page.getByLabel("Game notes", { exact: true });
    await notes.fill("A plan for the cave.");
    const pending = page.getByTestId("workspace-pending");
    await expect(pending).toHaveText("2 pending");

    const discard = async () => {
      await page.getByTestId("workspace-update-menu").click();
      const item = page.getByRole("menuitem", { name: "Discard changes", exact: true });
      await expect(item).toBeVisible();
      await reviewShot(page, `discard-menu-${width}`);
      await item.click();
      await expect(pending).toBeHidden();
    };
    await discard();
    await expect(notes).toHaveValue("");
    expect(await read("picture:1")).toBe(picture);
    expect(await read("logic:1")).toBe(source);
    await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
    await reviewShot(page, `discarded-${width}`);

    await page.getByTestId("workspace-undo").click();
    await expect(pending).toHaveText("2 pending");
    expect(await read("notes")).toBe("A plan for the cave.");
    expect(await read("picture:1")).toBeNull();
    await page.getByTestId("workspace-redo").click();
    await expect(pending).toBeHidden();
    expect(await read("picture:1")).toBe(picture);
    await workspaceSaved(page);

    // Closing the page right after leaves the game as it was, without the edits.
    await page.reload();
    await waitForRoom(page, 1, { coldBoot: true });
    await projectOpen(page);
    expect(await runningWorkspaceDocument(page, "logic:1")).toBe(source);
    expect(await read("picture:1")).toBe(picture);
    await expect(pending).toBeHidden();
  });

for (const [width, height] of [
  [1063, 815],
  [390, 844],
] as const) {
  test.describe("Draft viewport " + width, () => {
    test.use({ hasTouch: width === 390 });
    test(`Update game draft storyboard at ${width}${width === 1063 ? " @webkit-desktop" : " @phone"}`, async ({
      page,
      browserName,
    }) => {
      await page.setViewportSize({ width, height });
      await starter(page);
      await page.evaluate(async () => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const source = String(session.model.capture().read("logic:1")!.content);
        await session.update(
          [
            {
              key: "logic:1",
              content:
                source
                  .replace("position(o0, 80, 140);", "position(o0, 140, 140);")
                  .replace(
                    "player.control();",
                    "program.control(); move.obj(o0, 140, 140, 1, f180);",
                  ) +
                "\nif(isset(f180)){reset(f180);move.obj(o0,110,140,1,f181);}" +
                "if(isset(f181)){reset(f181);move.obj(o0,140,140,1,f180);}",
            },
          ],
          true,
        );
      });
      await page.getByTestId("part-room:1:picture:1").click();
      const studio = page.getByTestId("picture-studio");
      await expect(studio).toBeVisible();
      await studio.locator('[data-tool="rect"]').click();
      await studio.getByTestId("studio-tool-filled").check();
      await studio.locator('.workspace-palette [data-colour="4"]').click();
      const pane = studio.locator(".studio-pane");
      await page.evaluate(() => document.fonts.ready);
      await pane.hover();
      const box = (await pane.boundingBox())!;
      const zoom = box.height / 168;
      const before = await page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]);
      await pane.hover({ position: { x: 20.5 * 2 * zoom, y: 110.5 * zoom } });
      await page.mouse.down();
      await page.mouse.move(box.x + 24.5 * 2 * zoom, box.y + 114.5 * zoom, { steps: 4 });
      await page.mouse.up();
      // The drawing is the picture itself, unmarked; the tab says it waits for Update.
      const pending = page.getByRole("tab", { name: /PICTURE 1/ }).getByLabel("Pending change");
      await expect(pending).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath(`before-update-${width}.png`),
        animations: "disabled",
        scale: "css",
      });
      // The game bar names the room the game is in.
      await expect(page.getByTestId("workspace-room")).toContainText("Room 1");
      await expect(page.getByTestId("workspace-saved")).toBeVisible();
      await expect.soft(page.getByTestId("workspace-saved")).toHaveText("Draft saved");
      if (width <= 600) await page.getByRole("button", { name: "Game", exact: true }).click();
      await expect(page.getByTestId("workspace-live")).toBeVisible();
      await expect.soft(page.getByTestId("workspace-live")).toHaveText("Now");
      await expect(page.getByTestId("workspace-live")).toHaveAttribute(
        "title",
        "Timeline: present moment",
      );
      await expect(page.getByTestId("workspace-live")).toHaveAttribute(
        "aria-label",
        "Timeline: present moment",
      );
      expect(await page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22])).toBe(
        before,
      );
      const cycle = (await textHook(page)).cycle;
      const egoX = (await textHook(page)).egoX;
      await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
      await expect.poll(async () => (await textHook(page)).egoX).not.toBe(egoX);
      if (width <= 600) await page.getByRole("button", { name: "Edit", exact: true }).click();
      const shot = await page.screenshot({
        path: test.info().outputPath(`update-${width}.png`),
        animations: "disabled",
        scale: "css",
      });
      if (process.env["CI"] && browserName === "webkit" && width === 390)
        console.log(`PHONE_SHOT:${shot.toString("base64")}`);
      await page.getByTestId("workspace-update").click();
      await expect(pending).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]))
        .toBe(4);
      if (width === 1063) {
        await page.getByTestId("part-room:1:logic").click();
        await expect(
          page.getByTestId("workspace-logic-editor").locator(".view-lines"),
        ).toBeVisible();
        const layout = page.getByTestId("workspace-layout");
        await expect(layout).toBeVisible();
        if ((await layout.getAttribute("aria-pressed")) !== "true") await layout.click();
        await page.screenshot({
          path: test.info().outputPath(`update-${width}-side-by-side.png`),
          animations: "disabled",
          scale: "css",
        });
        await expect(layout).toHaveAttribute("aria-pressed", "true");
        await layout.click();
        await expect
          .poll(async () => {
            const surface = (await page
              .locator(".workspace-editor__surface:visible")
              .boundingBox())!;
            const editor = (await page
              .getByTestId("workspace-logic-editor")
              .locator(".monaco-editor")
              .boundingBox())!;
            return Math.abs(surface.width - editor.width);
          })
          .toBeLessThan(4);
        await page.screenshot({
          path: test.info().outputPath(`update-${width}-stacked.png`),
          animations: "disabled",
          scale: "css",
        });
      }
    });
  });
}

test("Help explains Update game after the retired live-edit tips are removed", async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("help-menu").click();
  await expect(page.getByTestId("btn-help-guide")).toBeVisible();
  await page.getByTestId("btn-help-guide").click();
  const help = page.getByTestId("help-guide");
  await expect(help).toBeVisible();
  await page.getByTestId("help-section-creating").click();
  await expect(help).toContainText(
    "Update puts the changed parts in the running game. The room starts again only when your change needs it.",
  );
  for (const [width, height] of [
    [1440, 900],
    [1063, 815],
    [390, 844],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    const shot = await page.screenshot({
      path: test.info().outputPath(`help-${width}.png`),
      animations: "disabled",
      scale: "css",
    });
    if (process.env["CI"] && browserName === "webkit" && width === 390)
      console.log(`PHONE_HELP_SHOT:${shot.toString("base64")}`);
  }
  await expect(help.getByRole("button", { name: "Show tips", exact: true })).toHaveCount(0);
});

test("reopening restores a saved draft and its dot while the game keeps its last update", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const before = await runningWorkspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(page, "logic:1", `// Restored draft\n${before}`, false);
  await workspaceSaved(page);
  await page.reload();
  await expect(page.getByTestId("parts-list")).toBeVisible({ timeout: DEADLINES.project });
  await expect(page.getByTestId("part-room:1:logic").getByLabel("Pending change")).toBeVisible();
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
  await openWorkspaceLogic(page);
  await expect(page.getByTestId("workspace-logic-editor").locator(".view-lines")).toBeVisible();
  await expect(page.getByTestId("workspace-logic-editor").locator(".view-lines")).toContainText(
    "Restored draft",
  );
});

test("Update starts the room again only for a change it needs, and its menu and ⇧⌘Enter always do @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const before = await runningWorkspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(
    page,
    "logic:1",
    before.replace("position(o0, 80, 140)", "position(o0, 42, 140)"),
    false,
  );
  const result = page.getByTestId("workspace-updated");
  const egoX = async () => (await textHook(page)).egoX;
  // The new place shows only when the room starts again, so Update starts it.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(result).toContainText("Updated · Meadow restarted");
  await expect.poll(egoX).toBe(42);
  const placed = await runningWorkspaceDocument(page, "logic:1");
  await page.locator(".game-surface:visible").click();
  await page.keyboard.down("ArrowRight");
  await expect.poll(egoX).toBeGreaterThan(50);
  await page.keyboard.up("ArrowRight");
  await page.keyboard.press("ArrowRight");
  const answer = async (text: string) =>
    replaceWorkspaceDocument(page, "logic:1", placed.replace("You stand", text), false);
  // An answer reaches the game where the hero stands.
  await answer("Now you stand");
  await page.getByTestId("workspace-update").click();
  await expect(result).toContainText("Updated · kept your place");
  expect(await egoX()).toBeGreaterThan(50);
  await reviewShot(page, "update-kept-place");
  await answer("Here you stand");
  await page.getByTestId("workspace-update-menu").click();
  await reviewShot(page, "update-menu");
  await page.getByRole("menuitem", { name: "Update and restart room", exact: true }).click();
  await expect(result).toContainText("Updated · Meadow restarted");
  await expect.poll(egoX).toBe(42);
  await answer("There you stand");
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect(result).toContainText("Updated · Meadow restarted");
});

test("Update never asks: a new item name keeps the moment, and a removed item starts the room again", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  const pending = page.getByTestId("workspace-pending");
  const result = page.getByTestId("workspace-updated");
  const nameObjects = async (...names: string[]) => {
    await page.evaluate(async (objects) => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      await session.stage([
        {
          key: "inventory",
          content: JSON.stringify(objects.map((name) => ({ name, startingRoom: 1 }))),
        },
      ]);
    }, names);
    await expect(pending).toHaveText("1 pending");
  };
  for (const [names, text] of [
    [["lantern", "rope"], "Updated · kept your place"],
    [["brass lantern", "rope"], "Updated · kept your place"],
    [["brass lantern"], "Updated · Meadow restarted"],
  ] as const) {
    await nameObjects(...names);
    await page.getByTestId("workspace-update").click();
    await expect(result).toContainText(text);
    await expect(pending).toBeHidden();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect
      .poll(async () => JSON.parse(await runningWorkspaceDocument(page, "inventory")).length)
      .toBe(names.length);
  }
});

/** The colour near the top left of a room's small picture, in the parts list or on the World map. */
const roomFace = (page: Page, selector: string) =>
  page.evaluate(async (selector) => {
    const shown = document.querySelector(selector);
    const source = shown?.getAttribute("src") ?? shown?.getAttribute("href");
    if (!source) return "none";
    const picture = new Image();
    picture.src = source;
    await picture.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(picture, 10, 10, 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join();
  }, selector);

test("an Update into another room gives that room its own small picture @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await workspaceSaved(page);
  const [sky, garden] = ["85,85,255", "0,170,170"];
  for (const [room, name] of [
    [8, "Garden"],
    [1, "Home"],
  ] as const) {
    await open(page, `part-room:${room}:logic`);
    const source = await runningWorkspaceDocument(page, `logic:${room}`);
    const edited = source.replace("accept.input();", `accept.input(); reset(f9${room});`);
    expect(edited).not.toBe(source);
    await replaceWorkspaceDocument(page, `logic:${room}`, edited, false);
    await page.getByTestId("workspace-update").click();
    await expect(page.getByTestId("workspace-updated")).toContainText(`${name} restarted`);
    expect((await textHook(page)).room).toBe(room);
    await expect
      .poll(() => roomFace(page, `[data-testid="part-room:${room}"] img`))
      .toBe(room === 8 ? garden : sky);
  }
  // Home was drawn last; Garden keeps what it showed when it was entered.
  expect(await roomFace(page, '[data-testid="part-room:8"] img')).toBe(garden);
  await page.getByTestId("btn-world-map").click();
  await expect.poll(() => roomFace(page, '[data-testid="map-node-8"] image')).toBe(garden);
  await expect.poll(() => roomFace(page, '[data-testid="map-node-1"] image')).toBe(sky);
});

test("a download holds the last update whole while the game waits to restart", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  const submit = (...names: string[]) =>
    page.evaluate(async (objects) => {
      const session = (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
      ).__AGI_PROJECT__.getSession();
      const content = JSON.stringify(objects.map((name) => ({ name, startingRoom: 1 })));
      const result = await session.submit({
        proposal: session.model.propose(session.model.capture(), "Name object", [
          { key: "inventory", content },
        ]),
        origin: "inventory",
        author: "creator",
        label: "Name object",
      });
      await session.flush();
      return result.status;
    }, names);
  expect(await submit("lantern", "coin")).toBe("committed");
  // The game goes on with a new name, but an item that is gone needs a restart.
  expect(await submit("brass lantern")).toBe("restartRequired");
  await expect(page.getByTestId("project-restart-notice")).toBeVisible();

  const dialog = page.getByTestId("settings-download-dialog");
  const download = async (project: boolean) => {
    const pending = page.waitForEvent("download");
    await downloadFromSettings(page, project);
    const archive = await readGameZip(new Uint8Array(await readFile(await (await pending).path())));
    expect(
      readInventoryObjects(archive.files["OBJECT"]!, PROFILES["2.936"]).map(({ name }) => name),
    ).toEqual(["brass lantern"]);
    return archive;
  };
  await download(false);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const { project } = await download(true);
  expect(
    JSON.stringify(project?.workspace?.documents.find(({ key }) => key === "inventory")),
  ).toContain("brass lantern");
  await expect(page.getByRole("alert").filter({ hasText: "Downloaded the game." })).toContainText(
    "Your play position is from before the last update, so this ZIP leaves it out.",
  );
  await page.screenshot({ path: test.info().outputPath("download-waiting-update.png") });
});

test("a Project file downloaded while updating Room 2 resumes Play in Room 1 in a fresh browser", async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await waitForGameInput(page);
  await waitForRoom(page, 1);
  const x = (await textHook(page)).egoX;
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(x + 8);
  await page.keyboard.press("ArrowRight");
  await waitForCycles(page, 3);
  const stopped = await textHook(page);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await page
    .getByTestId("parts-list")
    .getByRole("button", { name: "Add a room", exact: true })
    .click();
  const rename = page.getByTestId("room-rename-input");
  await rename.fill("Garden");
  await rename.press("Enter");
  await workspaceSaved(page);
  await page.getByTestId("part-room:1:logic").click();
  const action = page.getByTestId("workspace-update");
  await action.click();
  await expect(page.getByTestId("workspace-pending")).toBeHidden();
  await page.getByTestId("part-room:2:picture:2").click();
  await expect(action).toHaveAccessibleName("Play Garden");
  await action.click();
  await waitForRoom(page, 2);
  const changed =
    'display(21, 1, "Garden updated");\n' + (await runningWorkspaceDocument(page, "logic:2"));
  await replaceWorkspaceDocument(page, "logic:2", changed);
  await expect.poll(() => runningWorkspaceDocument(page, "logic:2")).toBe(changed);
  const download = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const path = await (await download).path();
  const archive = await readGameZip(new Uint8Array(await readFile(path)));
  expect(archive.progress?.autosave?.room).toBe(1);
  expect((await textHook(page)).room).toBe(2);
  const fresh = await browser.newContext();
  try {
    const other = await fresh.newPage();
    await other.goto("/");
    await other.getByTestId("game-zip-input").setInputFiles(path);
    const resume = other.getByTestId("btn-resume-cached");
    await expect(resume).toHaveText("Resume");
    await resume.click();
    await waitForRoom(other, 1, { coldBoot: true });
    await expect.poll(async () => (await textHook(other)).egoX).toBe(stopped.egoX);
  } finally {
    await fresh.close();
  }
});
