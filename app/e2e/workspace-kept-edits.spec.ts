import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import {
  configureAi,
  isolateStorage,
  openCreateAdventure,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  workspaceSaved,
} from "./engineProbe.ts";
import { DEADLINES } from "./deadlines.ts";
import {
  focusWorkspaceLogic,
  openStoredWorkspace,
  openWorkspaceLogic,
  storedDocument,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

/** What the open project reports about its unsaved edits. */
async function unsavedEdits(page: Page) {
  return page.evaluate(async () => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const drafts = probe.__AGI_PROJECT__.getSession().drafts();
    await drafts.ready;
    const text = (edits: readonly { key: string; content: unknown }[]) =>
      Object.fromEntries(edits.map(({ key, content }) => [key, String(content)]));
    return {
      error: drafts.status().error,
      readOnly: drafts.isBlocked(),
      pending: text(drafts.changes()),
      waiting: text(drafts.waiting()),
    };
  });
}

async function typeInLogic(page: Page, room: number, text: string): Promise<void> {
  await openWorkspaceLogic(page, room);
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(text);
  await expect.poll(() => workspaceDocument(page, `logic:${room}`)).toContain(text.trim());
  await workspaceSaved(page);
  await expect(page.getByTestId("workspace-saved")).toHaveText("Draft saved");
}

// The rule: a room the AI builds while you play changes other parts of the game, so an
// unsaved edit in LOGIC 1 stays yours to keep typing in. No part of the project locks.
test("an unsaved LOGIC 1 edit stays editable after Play builds a new room", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-custom").click();
  await page.getByTestId("custom-adventure-input").fill("A small stub adventure.");
  await page.getByTestId("boot-game").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceSaved(page);
  const title = (await page.getByRole("heading", { level: 1 }).first().textContent())!.trim();

  await typeInLogic(page, 1, "\n// KEPT_EDIT");

  // Home, then Play: walking east has the stub provider build room 2 in the saved game.
  await page.goto("/");
  await savedGameCard(page, title).getByTestId("btn-resume-cached").click();
  const input = page.getByTestId("input-line");
  await expect(input).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await input.focus();
  if ((await textHook(page)).modal !== null) {
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  }
  await input.fill("east");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await textHook(page)).modal, { timeout: 10_000 }).toBe("print");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);

  await page.goto("/");
  await openStoredWorkspace(page, title);
  // The room Play built is part of the game that Create opens.
  expect(
    await page.evaluate(() => {
      const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
      return Object.keys(probe.__AGI_PROJECT__.getSession().model.capture().documents());
    }),
  ).toContain("logic:2");
  const reopened = await unsavedEdits(page);
  expect(reopened.error).toBe("");
  expect(reopened.readOnly).toBe(false);
  expect(reopened.waiting).toEqual({});
  expect(reopened.pending["logic:1"]).toContain("KEPT_EDIT");
  await expect(page.getByTestId("kept-edits")).toHaveCount(0);
  await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
  await expect(page.getByText(/another tab/)).toHaveCount(0);

  await typeInLogic(page, 1, "\n// TYPED_AFTER_REOPENING");
  expect(await workspaceDocument(page, "logic:1")).toContain("KEPT_EDIT");
  await page.screenshot({ path: test.info().outputPath("kept-edit-after-new-room.png") });
});

// The rule: a project that version 1.3.3 opened read-only opens for editing. Its stored edits
// carry no record of their own part, so an edit from an older game waits beside the game, is
// named on screen, and is in Download unsaved edits. Update leaves it alone.
test("a project locked by 1.3.3 opens with its edit kept and other parts editable", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Released lock");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await workspaceSaved(page);
  const projectId = await page.evaluate(() => location.hash.split("/")[1]!);
  await typeInLogic(page, 1, "\n// TYPED_IN_133");

  // Rewrite the stored edit as 1.3.3 left it: no record of its part, and the whole-game
  // identity of an older game. 1.3.3 opens such a project read-only.
  const rewrite = (older: boolean) =>
    page.evaluate(
      async ({ projectId, older }) => {
        const names = (await indexedDB.databases()).map((entry) => entry.name!);
        let rewritten = 0;
        for (const name of names) {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error!);
          });
          if (db.objectStoreNames.contains("projects")) {
            const store = db.transaction("projects", "readwrite").objectStore("projects");
            const key = `part-drafts/${projectId}/logic:1`;
            const row = await new Promise<Record<string, unknown> | undefined>(
              (resolve, reject) => {
                const request = store.get(key);
                request.onsuccess = () => resolve(request.result as Record<string, unknown>);
                request.onerror = () => reject(request.error!);
              },
            );
            if (row) {
              delete row["basePart"];
              if (older) row["baseImage"] = "0".repeat(64);
              await new Promise<void>((resolve, reject) => {
                const request = store.put(row);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error!);
              });
              rewritten++;
            }
          }
          db.close();
        }
        return rewritten;
      },
      { projectId, older },
    );

  // Saved over the game as it still stands: an ordinary unsaved edit.
  expect(await rewrite(false)).toBe(1);
  await page.reload();
  await workspaceSaved(page);
  const current = await unsavedEdits(page);
  expect(current.error).toBe("");
  expect(current.waiting).toEqual({});
  expect(current.pending["logic:1"]).toContain("TYPED_IN_133");
  await expect(page.getByTestId("kept-edits")).toHaveCount(0);

  // Saved over an older game: the project that 1.3.3 locked.
  expect(await rewrite(true)).toBe(1);
  await page.reload();
  await workspaceSaved(page);
  const locked = await unsavedEdits(page);
  expect(locked.error).toBe("");
  expect(locked.readOnly).toBe(false);
  expect(locked.waiting["logic:1"]).toContain("TYPED_IN_133");
  const notice = page.getByTestId("kept-edits");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("LOGIC 1 changed in the game after your unsaved edit.");
  await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
  await expect(page.getByText(/another tab/)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("kept-edit-notice.png") });

  const downloading = page.waitForEvent("download");
  await notice.getByRole("button", { name: "Download unsaved edits", exact: true }).click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe("agi-unsaved-edits.zip");
  const bytes = (await readFile((await file.path())!)).toString();
  expect(bytes).toContain("unsaved-edits/logic-1.txt");
  expect(bytes).toContain("TYPED_IN_133");

  // Another part is edited and updated while LOGIC 1 waits.
  await page.getByTestId("part-notes").click();
  await page.getByLabel("Game notes", { exact: true }).fill("Typed after reopening");
  await workspaceSaved(page);
  await page.getByTestId("workspace-update").click();
  await expect
    .poll(() => storedDocument(page, projectId, "notes"), { timeout: DEADLINES.save })
    .toBe("Typed after reopening");
  await workspaceSaved(page);
  expect(await storedDocument(page, projectId, "logic:1")).not.toContain("TYPED_IN_133");
  expect((await unsavedEdits(page)).waiting["logic:1"]).toContain("TYPED_IN_133");

  await page.reload();
  await workspaceSaved(page);
  expect((await unsavedEdits(page)).waiting["logic:1"]).toContain("TYPED_IN_133");
  await expect(notice).toBeVisible();
});
