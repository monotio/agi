import { readFile } from "node:fs/promises";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { isAuxiliaryFileName, isPlayableFileName } from "../../src/container/playableFiles.ts";
import { DEV_KEYS_PATH } from "../devKeys.config.ts";
import { readZipEntries } from "../src/archive/gameZip.ts";
import { DEADLINES } from "./deadlines.ts";
import { playFromCreate, savedGameCard, textHook, waitForGameInput } from "./engineProbe.ts";
import { expect, keepDetectedProfile, reviewShot, test } from "./test.ts";
import { findWorkspaceLogic, openWorkspaceLogic, workspaceDocument } from "./workspaceShared.ts";

const TITLE = "Bluebird meadow";
const LOGIC = "logic:1";
const ACCEPTED_REPLY = "A lamp glows.";
const DRAFT_REPLY = "A blue lamp glows.";
const MISTAKE = "A lamp growls.";

function activate(control: Locator, touch: boolean): Promise<void> {
  return touch ? control.tap() : control.click();
}

async function replaceReply(page: Page, before: string, after: string): Promise<void> {
  const source = await workspaceDocument(page, LOGIC);
  expect(source).toContain(`print("${before}")`);
  await findWorkspaceLogic(page, before);
  await page.keyboard.insertText(after);
  await expect.poll(() => workspaceDocument(page, LOGIC)).toBe(source.replace(before, after));
  await expect(page.getByTestId("workspace-saved")).toHaveText("Draft saved", {
    timeout: DEADLINES.save,
  });
}

async function undoEdit(page: Page, restored: string, touch: boolean): Promise<void> {
  await activate(page.getByTestId("workspace-undo"), touch);
  await expect.poll(() => workspaceDocument(page, LOGIC)).toBe(restored);
}

async function reviewDraft(page: Page, editor: Locator, shot: string): Promise<void> {
  await findWorkspaceLogic(page, DRAFT_REPLY);
  const lines = editor.locator(".view-lines");
  await expect(lines).toBeVisible();
  await expect(lines).toContainText(DRAFT_REPLY, { useInnerText: true });
  await reviewShot(page, shot);
}

async function updateGame(page: Page, touch: boolean): Promise<void> {
  const update = page.getByTestId("workspace-update");
  await expect(update).toHaveAccessibleName(/^Update\b/);
  await activate(update, touch);
  await expect(page.getByTestId("workspace-updated")).toBeVisible({ timeout: DEADLINES.save });
  await expect(page.getByTestId("workspace-saved")).toHaveText("Saved", {
    timeout: DEADLINES.save,
  });
}

async function checkLook(page: Page, reply: string, touch: boolean, shot?: string): Promise<void> {
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  const pad = page.getByTestId("touch-controls");
  if (touch) await pad.getByRole("button", { name: "Type on the keyboard", exact: true }).tap();
  await waitForGameInput(page);
  const command = page.getByRole("textbox", { name: "Game command", exact: true });
  const enter = pad.getByRole("button", { name: "Enter", exact: true });
  await command.fill("look");
  if (touch) await enter.tap();
  else await command.press("Enter");
  await expect
    .poll(async () => {
      const { modal, rows } = await textHook(page);
      return modal === "print" ? rows.join(" ").replace(/#/g, " ").replace(/\s+/g, " ") : "";
    })
    .toContain(reply);
  if (shot) await reviewShot(page, shot);
  if (touch) await enter.tap();
  else await command.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
}

async function downloadGame(
  page: Page,
  kind: "playable" | "project",
  touch: boolean,
): Promise<string> {
  await activate(page.getByTestId("settings-menu"), touch);
  await activate(page.getByTestId("btn-download-game"), touch);
  const dialog = page.getByTestId("settings-download-dialog");
  await expect(dialog).toBeVisible();
  const pending = page.waitForEvent("download");
  await activate(
    dialog.getByTestId(kind === "project" ? "download-library-game" : "export-library-game"),
    touch,
  );
  const path = test.info().outputPath(`${kind}.zip`);
  await (await pending).saveAs(path);
  return path;
}

async function openDownload(page: Page, path: string, touch: boolean): Promise<void> {
  await page.goto("/");
  await activate(page.getByTestId("open-game-menu"), touch);
  const choosing = page.waitForEvent("filechooser");
  await activate(page.getByTestId("open-game-zip"), touch);
  await (await choosing).setFiles(path);
  await activate(savedGameCard(page, TITLE).getByTestId("btn-resume-cached"), touch);
  await expect(page.getByRole("heading", { name: TITLE, exact: true, level: 1 })).toBeVisible();
}

for (const touch of [false, true]) {
  test.describe(touch ? "Phone creator" : "Desktop creator", () => {
    test.use({
      hasTouch: touch,
      viewport: touch ? { width: 390, height: 844 } : { width: 1063, height: 815 },
    });

    test(`shares the last update and restores the private draft ${touch ? "@phone" : "@webkit-desktop"}`, async ({
      baseURL,
      browser,
      browserName,
      context,
      page,
    }, info) => {
      if (browserName === "webkit") {
        // Creating, exporting and reopening in two fresh browsers took up to
        // 91 seconds under load. Keep the individual step deadlines intact.
        info.setTimeout(270_000);
      }
      if (info.project.name === "desktop-webkit") {
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      const screenshot = (name: string) =>
        `creator-project-${info.project.name}-${page.viewportSize()!.width}-${name}`;
      const origin = new URL(baseURL!).origin;
      const unexpectedRequests: string[] = [];

      async function guardNetwork(target: BrowserContext): Promise<void> {
        await target.route(/^https?:/, (route) => {
          const url = new URL(route.request().url());
          if (
            url.origin !== origin ||
            /^\/api(?:\/|$)/.test(url.pathname) ||
            url.pathname === DEV_KEYS_PATH
          ) {
            unexpectedRequests.push(url.origin + url.pathname);
            return route.abort();
          }
          // Keep the Home shelf independent of contributor-installed games.
          if (url.pathname === "/fixtures/") return route.fulfill({ json: [] });
          return route.continue();
        });
      }

      async function reopen(path: string, verify: (fresh: Page) => Promise<void>): Promise<void> {
        const freshContext = await browser.newContext({
          viewport: page.viewportSize(),
          hasTouch: touch,
        });
        try {
          await guardNetwork(freshContext);
          const fresh = await freshContext.newPage();
          await keepDetectedProfile(fresh);
          await openDownload(fresh, path, touch);
          await verify(fresh);
        } finally {
          await freshContext.close();
        }
      }

      await guardNetwork(context);
      await page.goto("/#create-adventure");
      await page
        .getByTestId("create-adventure-disclosure")
        .getByLabel("Name", { exact: true })
        .fill(TITLE);
      await activate(page.getByTestId("local-create-kind-starter"), touch);
      await activate(page.getByRole("button", { name: "Start building", exact: true }), touch);
      await expect(page.getByTestId("parts-list")).toBeAttached({ timeout: DEADLINES.project });
      await openWorkspaceLogic(page);
      const sourceUrl = page.url();
      const original = await workspaceDocument(page, LOGIC);
      const starterReply = /if \(said\("look"\)\)\s*\{\s*print\("([^"\n]+)"\)/.exec(original)?.[1];
      if (!starterReply) throw new Error("Starter has no reply to LOOK in room 1.");

      await replaceReply(page, starterReply, MISTAKE);
      await undoEdit(page, original, touch);
      await replaceReply(page, starterReply, ACCEPTED_REPLY);
      await updateGame(page, touch);
      await openWorkspaceLogic(page);
      const draft = original.replace(starterReply, DRAFT_REPLY);
      await replaceReply(page, ACCEPTED_REPLY, DRAFT_REPLY);

      await page.reload();
      const editor = await openWorkspaceLogic(page);
      await expect.poll(() => workspaceDocument(page, LOGIC)).toBe(draft);
      await reviewDraft(page, editor, screenshot("source-draft"));

      await test.step("Open the playable ZIP in a fresh browser", async () => {
        const path = await downloadGame(page, "playable", touch);
        const entries = await readZipEntries(new Uint8Array(await readFile(path)));
        expect(
          [...entries.keys()].filter(
            (name) =>
              name !== "GAME.JSON" && !isPlayableFileName(name) && !isAuxiliaryFileName(name),
          ),
          "the playable ZIP contains only public game files",
        ).toEqual([]);
        for (const [name, bytes] of entries)
          expect(Buffer.from(bytes).includes(DRAFT_REPLY), `draft text in ${name}`).toBe(false);
        await reopen(path, (fresh) =>
          checkLook(fresh, ACCEPTED_REPLY, touch, screenshot("playable-look")),
        );
      });

      await test.step("Continue the private project in a fresh browser", async () => {
        const path = await downloadGame(page, "project", touch);
        await reopen(path, async (fresh) => {
          await checkLook(fresh, ACCEPTED_REPLY, touch, screenshot("backup-look"));
          const importedEditor = await openWorkspaceLogic(fresh);
          await expect(fresh).not.toHaveURL(sourceUrl);
          await expect
            .poll(() => workspaceDocument(fresh, LOGIC), {
              message:
                "opening the private project restores the unfinished LOGIC as an editable draft",
            })
            .toBe(draft);
          await reviewDraft(fresh, importedEditor, screenshot("backup-draft"));
          await replaceReply(fresh, DRAFT_REPLY, MISTAKE);
          await undoEdit(fresh, draft, touch);
          await updateGame(fresh, touch);
          await playFromCreate(fresh);
          await checkLook(fresh, DRAFT_REPLY, touch, screenshot("backup-updated-look"));
        });
      });

      await page.reload();
      await openWorkspaceLogic(page);
      await expect(page).toHaveURL(sourceUrl);
      await expect.poll(() => workspaceDocument(page, LOGIC)).toBe(draft);
      await expect(page.getByTestId("workspace-saved")).toHaveText("Draft saved", {
        timeout: DEADLINES.save,
      });
      await playFromCreate(page);
      await checkLook(page, ACCEPTED_REPLY, touch, screenshot("source-look"));
      expect(unexpectedRequests, "no provider or external requests in any browser context").toEqual(
        [],
      );
    });
  });
}
