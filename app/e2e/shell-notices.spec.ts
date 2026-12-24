import { expect, reviewShot, test } from "./test.ts";
import { enterCreateMode, isolateStorage, waitForRoom, workspaceUpdated } from "./engineProbe.ts";

test("recovery dialogs leave the game its space when the last notice disappears @webkit-desktop @phone", async ({
  page,
  context,
}) => {
  const phone = test.info().project.name === "iphone-webkit";
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1063, height: 815 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  const band = page.locator(".shell-notices");
  const bandHeight = async () => (await band.boundingBox())!.height;
  await expect.poll(bandHeight).toBe(0);

  const pending = await page.evaluate(async () => {
    const { listCachedGames } = await import("/src/project/gameStorage.ts");
    const { projectSaveJournalKey, markProjectSaveRecovery } =
      await import("/src/project/projectSaveJournal.ts");
    const id = listCachedGames()[0]!.projectId;
    const key = projectSaveJournalKey(id, "notice-geometry");
    localStorage.setItem(key, "retained pending edits");
    markProjectSaveRecovery(localStorage, key, "Project changed in another tab");
    return { id, key };
  });
  const notice = band.getByTestId("pending-edit-recovery");
  await expect(notice).toBeVisible();
  await expect.poll(bandHeight).toBeGreaterThan(0);
  const withNotice = await bandHeight();
  const dialog = page.getByTestId("discard-edits-dialog");
  await notice.getByRole("button", { name: "Discard edits", exact: true }).click();
  await expect(dialog).toBeVisible();
  expect(await bandHeight()).toBe(withNotice);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await bandHeight()).toBe(withNotice);
  await notice.getByRole("button", { name: "Discard edits", exact: true }).click();
  await expect(dialog).toBeVisible();

  const other = await context.newPage();
  await other.goto("/");
  await other.evaluate(async (id) => {
    const { readProjectSaveRecoveries, discardProjectSaveRecoveries } =
      await import("/src/project/projectSaveJournal.ts");
    discardProjectSaveRecoveries(localStorage, id, readProjectSaveRecoveries(localStorage, id));
  }, pending.id);
  await page.bringToFront();
  await expect(notice).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect.poll(bandHeight).toBe(0);
  await page.screenshot({ path: test.info().outputPath("dialog-without-notice.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect.poll(bandHeight).toBe(0);

  await page.evaluate(async ({ key }) => {
    const { markProjectSaveRecovery } = await import("/src/project/projectSaveJournal.ts");
    localStorage.setItem(key, "retained pending edits");
    markProjectSaveRecovery(localStorage, key, "Project changed in another tab");
  }, pending);
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Discard edits", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Discard edits", exact: true }).click();
  await expect(notice).toBeHidden();
  await expect(dialog).toBeHidden();
  await expect.poll(bandHeight).toBe(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), pending.key)).toBeNull();
});

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`the note about a new copy covers neither the game nor the tabs at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await isolateStorage(page);
    await page.goto("/");
    await page.getByTestId("catalog-play-adventure-department").click();
    await waitForRoom(page, 1, { coldBoot: true });
    await enterCreateMode(page);
    // The button knows before the list is drawn, while Create still opens.
    const parts = page.getByTestId("workspace-parts");
    if ((await parts.getAttribute("aria-pressed")) !== "true") await parts.click();
    await page.getByTestId("part-notes").click();
    await page.getByLabel("Game notes", { exact: true }).fill("my own copy");
    await workspaceUpdated(page);
    const note = page.getByTestId("copy-created-note");
    await expect(note).toBeInViewport({ ratio: 1 });
    await reviewShot(page, `copy-note-${width}`);
    if (width === 1280) await expect(page.locator(".screen")).toBeVisible();
    const box = (await note.boundingBox())!;
    for (const [name, covered] of [
      ["the game", page.locator(".screen")],
      ["the tabs", page.getByTestId("workspace-editor").getByRole("tab")],
    ] as const)
      for (const shown of await covered.filter({ visible: true }).all()) {
        const other = (await shown.boundingBox())!;
        const across =
          Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x);
        const down =
          Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y);
        expect
          .soft(Math.min(across, down), `${name}: pixels under the note`)
          .toBeLessThanOrEqual(0);
      }
  });
