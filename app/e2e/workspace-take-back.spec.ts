import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import { isolateStorage, waitForRoom, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";
import { heardFrom, storedDocument } from "./workspaceShared.ts";

// Take back returns a game to this tab after another tab opened it. The other tab may have
// typed meanwhile, so this tab first saves its own unsaved edits and then opens the project as
// storage holds it. If its edits cannot be saved, nothing is reloaded and the tab says so.
// While the project reopens, typing is refused where the creator can see it.

type Probe = { __AGI_PROJECT__: { getSession(): ProjectSession | null } };

async function projectOpen(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as unknown as Probe).__AGI_PROJECT__.getSession() !== null,
  );
}

async function parts(page: Page): Promise<void> {
  if (page.viewportSize()!.width <= 600 && !(await page.getByTestId("parts-list").isVisible()))
    await page.getByTestId("workspace-parts").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
}

/** A new starter project open in Create on its Notes. */
async function starter(page: Page): Promise<string> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await projectOpen(page);
  await workspaceSaved(page);
  await openNotes(page);
  return page.evaluate(() => location.hash.split("/")[1]!);
}

async function openNotes(page: Page) {
  await parts(page);
  await page.getByTestId("part-notes").click();
  const notes = page.getByLabel("Game notes", { exact: true });
  await expect(notes).toBeVisible();
  await expect(notes).toHaveJSProperty("readOnly", false);
  return notes;
}

/** A phone shows the editor or the game. */
async function show(page: Page, view: "Edit" | "Game"): Promise<void> {
  if (page.viewportSize()!.width > 600) return;
  await page
    .getByRole("group", { name: "Workspace view", exact: true })
    .getByRole("button", { name: view, exact: true })
    .click();
}

/** The same project in a second tab, which takes the game from the first. */
async function secondTab(page: Page): Promise<Page> {
  const other = await page.context().newPage();
  await other.goto(page.url());
  await waitForRoom(other, 1, { coldBoot: true });
  await projectOpen(other);
  await show(page, "Game");
  await expect(page.getByTestId("other-tab-notice")).toBeVisible();
  return other;
}

async function unsavedNotes(page: Page): Promise<string | undefined> {
  await projectOpen(page);
  return page.evaluate(async () => {
    const drafts = (window as unknown as Probe).__AGI_PROJECT__.getSession()!.drafts();
    await drafts.ready;
    const notes = drafts.changes().find(({ key }) => key === "notes")?.content;
    return typeof notes === "string" ? notes : undefined;
  });
}

for (const updated of [false, true])
  test(`Take back after the other tab typed${updated ? " and updated the game" : ""} shows its text, and I edit and save again`, async ({
    page,
  }) => {
    // This tab handed everything over, so Take back is all it offers, also after an update.
    await page.setViewportSize({ width: 1280, height: 720 });
    const projectId = await starter(page);
    const notes = page.getByLabel("Game notes", { exact: true });
    await notes.fill("First tab.");
    await workspaceSaved(page);

    const other = await secondTab(page);
    const otherNotes = await openNotes(other);
    await expect(otherNotes).toHaveValue("First tab.");
    await otherNotes.fill("First tab. Second tab.");
    await workspaceSaved(other);
    if (updated) {
      await workspaceUpdated(other);
      await heardFrom(page, other);
      await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
      await page.screenshot({
        path: test.info().outputPath("take-back-after-update.png"),
        animations: "disabled",
      });
    }

    // The first tab still shows its own text, and cannot type.
    const notice = page.getByTestId("other-tab-notice");
    await expect(notice).toContainText("This game is open in another tab.");
    await expect(notes).toHaveJSProperty("readOnly", true);
    await expect(notes).toHaveValue("First tab.");

    await notice.getByRole("button", { name: "Take back", exact: true }).click();
    await expect(notice).toBeHidden();
    await expect(other.getByTestId("other-tab-notice")).toBeVisible();
    await expect(notes).toHaveValue("First tab. Second tab.");
    await expect(notes).toHaveJSProperty("readOnly", false);
    expect(await unsavedNotes(page)).toBe(updated ? undefined : "First tab. Second tab.");
    expect(await storedDocument(page, projectId, "notes")).toBe(
      updated ? "First tab. Second tab." : null,
    );
    await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);

    // The creator goes on: another edit, Update, and the game holds all of it after a reload.
    await notes.fill("First tab. Second tab. First tab again.");
    await workspaceSaved(page);
    expect(await unsavedNotes(page)).toBe("First tab. Second tab. First tab again.");
    await expect(page.getByTestId("stale-tab-note")).toHaveCount(0);
    await workspaceUpdated(page);
    await other.close();
    await page.reload();
    await waitForRoom(page, 1, { coldBoot: true });
    await projectOpen(page);
    await workspaceSaved(page);
    expect(await storedDocument(page, projectId, "notes")).toBe(
      "First tab. Second tab. First tab again.",
    );
    expect(await unsavedNotes(page)).toBeUndefined();
    await expect(page.getByTestId("other-tab-notice")).toHaveCount(0);
  });

for (const size of [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
])
  test(`Take back keeps this tab as it is when its unsaved edits cannot be saved ${size.width}${size.tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await starter(page);
    const notes = page.getByLabel("Game notes", { exact: true });
    await notes.fill("Only in the first tab.");
    await workspaceSaved(page);
    // Storage refuses this tab's next save of its unsaved edits, once each time it is armed: first
    // the save that makes way for the other tab, then the one before Take back.
    await page.evaluate(() => {
      const session = (window as unknown as Probe).__AGI_PROJECT__.getSession()!;
      const drafts = session.drafts();
      const flush = drafts.flush.bind(drafts);
      const probe = Object.assign(window, { sameProject: session, refuseSaves: 1 });
      drafts.flush = () =>
        probe.refuseSaves-- > 0 ? Promise.reject(new Error("Storage refused the write")) : flush();
    });
    await secondTab(page);
    await page.evaluate(() => Object.assign(window, { refuseSaves: 1 }));
    const sameProject = () =>
      page.evaluate(
        () =>
          (window as unknown as Probe).__AGI_PROJECT__.getSession() ===
          (window as unknown as { sameProject: ProjectSession }).sameProject,
      );

    // The notice shows beside whichever of the two a phone shows, because it says why typing stops.
    const notice = page.getByTestId("other-tab-notice");
    for (const view of ["Edit", "Game"] as const) {
      await show(page, view);
      await expect(notice).toContainText("This game is open in another tab.");
      await expect(notice).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: test.info().outputPath(`other-tab-${view}-${size.width}.png`),
        animations: "disabled",
      });
    }
    await notice.getByRole("button", { name: "Take back", exact: true }).click();
    await expect(notice).toContainText(
      "This tab could not save its unsaved edits, so it still shows its own version. Download them, or retry.",
    );
    await expect(notice.getByRole("button", { name: "Take back", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(1);
    expect(await sameProject()).toBe(true);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: test.info().outputPath(`take-back-unsaved-${size.width}.png`),
      animations: "disabled",
    });
    await show(page, "Edit");
    await expect(notes).toHaveValue("Only in the first tab.");
    await expect(notes).toHaveJSProperty("readOnly", true);
    await show(page, "Game");

    const download = page.waitForEvent("download");
    await notice.getByRole("button", { name: "Download unsaved edits", exact: true }).click();
    expect((await download).suggestedFilename()).toMatch(/unsaved/i);

    // Retry fails the same way while storage refuses, and works once it accepts the write.
    await page.evaluate(() => Object.assign(window, { refuseSaves: 1 }));
    await notice.getByRole("button", { name: "Retry", exact: true }).click();
    await page.waitForFunction(
      () => (window as unknown as { refuseSaves: number }).refuseSaves < 1,
    );
    await expect(notice.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    expect(await sameProject()).toBe(true);
    await notice.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(notice).toBeHidden();
    await show(page, "Edit");
    await expect(notes).toHaveJSProperty("readOnly", false);
    await expect(notes).toHaveValue("Only in the first tab.");
    expect(await sameProject()).toBe(false);
    await notes.fill("Only in the first tab. And on.");
    await workspaceSaved(page);
    expect(await unsavedNotes(page)).toBe("Only in the first tab. And on.");
  });

test("typing while Take back saves and reopens the project is refused, and the text returns as it was", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  const notes = page.getByLabel("Game notes", { exact: true });
  await notes.fill("Before.");
  await workspaceSaved(page);
  await secondTab(page);
  // Hold the check of the stored game, so Take back stays in progress while the creator types.
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const held = new Promise<void>((release) => Object.assign(window, { release }));
    crypto.subtle.digest = async (...input) => {
      await held;
      return digest(...input);
    };
  });

  const notice = page.getByTestId("other-tab-notice");
  await notice.getByRole("button", { name: "Take back", exact: true }).click();
  await expect(notice).toHaveText("Opening this game as it was last saved.");
  await expect(notes).toHaveJSProperty("readOnly", true);
  await notes.focus();
  await page.keyboard.type("Typed while it reopened.");
  await expect(notes).toHaveValue("Before.");
  expect(await unsavedNotes(page)).toBe("Before.");
  await expect(notice).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("take-back-opening.png"),
    animations: "disabled",
  });

  await page.evaluate(() => (window as unknown as { release(): void }).release());
  await expect(notice).toBeHidden();
  await expect(notes).toHaveJSProperty("readOnly", false);
  await expect(notes).toHaveValue("Before.");
  await notes.fill("Before. After.");
  await workspaceSaved(page);
  expect(await unsavedNotes(page)).toBe("Before. After.");
});
