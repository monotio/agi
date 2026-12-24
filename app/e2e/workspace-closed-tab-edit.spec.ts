import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import { isolateStorage, waitForRoom, workspaceSaved } from "./engineProbe.ts";
import { readZipEntries } from "../src/archive/gameZip.ts";

// Two tabs edited the same part, and the tab whose edit was refused is closed. Its edit is
// still in the browser. The project says so, Download unsaved edits holds both versions, and
// Discard changes lets the creator go on.

type Probe = { __AGI_PROJECT__: { getSession(): ProjectSession | null } };

async function projectOpen(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as unknown as Probe).__AGI_PROJECT__.getSession() !== null,
  );
}

async function openNotes(page: Page) {
  if (page.viewportSize()!.width <= 600 && !(await page.getByTestId("parts-list").isVisible()))
    await page.getByTestId("workspace-parts").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.getByTestId("part-notes").click();
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toBeVisible();
  return notes;
}

/**
 * What a second tab leaves when it types into the same part and closes after its save was
 * refused: a recovery copy of its edit, standing on an edit the stored one has moved past.
 */
async function leaveClosedTabEdit(page: Page, typeHere: () => Promise<void>): Promise<void> {
  const projectId = await page.evaluate(() => location.hash.split("/")[1]!);
  await page.evaluate(async (projectId) => {
    const { openProjectDrafts } = await import("/src/project/projectPartDrafts.ts");
    const { loadAuthoredGameWithHistoryLifetime } = await import("/src/project/gameStorage.ts");
    const stored = await loadAuthoredGameWithHistoryLifetime(projectId as never);
    const other = openProjectDrafts({
      read: () => undefined,
      projectId,
      lifetime: stored!.lifetime!,
    });
    await other.ready;
    Object.assign(window, { otherTab: other });
  }, projectId);
  await typeHere();
  await page.evaluate(async () => {
    const other = (
      window as unknown as {
        otherTab: {
          stage(changes: { key: string; content: string }[]): void;
          flush(): Promise<void>;
          dispose(): void;
        };
      }
    ).otherTab;
    other.stage([{ key: "notes", content: "First. Typed in the other tab." }]);
    await other.flush().then(
      () => {
        throw new Error("The other tab's save was expected to be refused.");
      },
      () => undefined,
    );
    other.dispose();
  });
}

for (const size of [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
])
  test(`an edit left by a closed tab is downloaded with mine, then discarded, and I edit and save again ${size.width}${size.tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await waitForRoom(page, 1);
    await projectOpen(page);
    await workspaceSaved(page);
    let notes = await openNotes(page);
    await notes.fill("First.");
    await workspaceSaved(page);
    await leaveClosedTabEdit(page, async () => {
      await notes.fill("First. Typed in this tab.");
      await workspaceSaved(page);
    });

    await page.reload();
    await waitForRoom(page, 1, { coldBoot: true });
    await projectOpen(page);
    notes = await openNotes(page);
    const notice = page.locator(".workspace-error");
    await expect(notice).toContainText(
      "A draft changed in another tab that is now closed. Download your unsaved edits to keep both versions, then choose Discard changes.",
    );
    await expect(notes).toHaveValue("First. Typed in this tab.");
    await expect(notes).toHaveJSProperty("readOnly", true);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: test.info().outputPath(`closed-tab-edit-${size.width}.png`),
      animations: "disabled",
    });

    const download = page.waitForEvent("download");
    await notice.getByRole("button", { name: "Download unsaved edits", exact: true }).click();
    const entries = await readZipEntries(
      new Uint8Array(await readFile(await (await download).path())),
    );
    // The ZIP reader upper-cases entry names.
    expect(
      Object.fromEntries(
        [...entries].map(([name, bytes]) => [name, new TextDecoder().decode(bytes)]),
      ),
    ).toEqual({
      "UNSAVED-EDITS/NOTES.TXT": "First. Typed in this tab.",
      "UNSAVED-EDITS/NOTES-FROM-CLOSED-TAB.TXT": "First. Typed in the other tab.",
    });

    await notice.getByRole("button", { name: "Discard changes", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Discard changes?", exact: true });
    await expect(dialog).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`closed-tab-discard-${size.width}.png`),
      animations: "disabled",
    });
    await dialog.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(notice).toBeHidden();
    await expect(notes).toHaveValue("");
    await expect(notes).toHaveJSProperty("readOnly", false);

    // The creator goes on, and the project opens unlocked the next time.
    await notes.fill("A fresh start.");
    await workspaceSaved(page);
    await page.reload();
    await waitForRoom(page, 1, { coldBoot: true });
    await projectOpen(page);
    notes = await openNotes(page);
    await expect(notes).toHaveValue("A fresh start.");
    await expect(notes).toHaveJSProperty("readOnly", false);
    await expect(page.locator(".workspace-error")).toHaveCount(0);
    await notes.fill("A fresh start. And on.");
    await workspaceSaved(page);
  });
