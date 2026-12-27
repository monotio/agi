import { readFile } from "node:fs/promises";
import type { Download } from "@playwright/test";
import { expect, test } from "./test.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import {
  downloadFromSettings,
  enterCreateMode,
  enterPlayMode,
  isolateStorage,
  openGameDownload,
  openGameOptions,
  openWorkspaceAgent,
  openWorldMap,
  openWorldRoom,
  refuseDraftWrites,
  savedGameCard,
  screenText,
  waitForCycles,
  waitForRoom,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  pasteWorkspaceLogic,
  runningWorkspaceDocument,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

async function openDownloadedZip(download: Promise<Download>) {
  const path = await (await download).path();
  return readGameZip(new Uint8Array(await readFile(path!)));
}

test("private downloads restore unfinished LOGIC beside the last update", async ({
  page,
  browser,
  baseURL,
}) => {
  const key = "logic:1";
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Export boundary");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await workspaceSaved(page);
  await openWorkspaceLogic(page);
  const accepted = await runningWorkspaceDocument(page, key);
  const unfinished = accepted.replace("sunny clearing", "exported clearing");
  expect(unfinished).not.toBe(accepted);
  await openGameOptions(page, "settings-menu");
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const model = monaco.editor
      .getModels()
      .find((model) => model.getValue().includes("sunny clearing"))!;
    (window as unknown as { editExportSource(): void }).editExportSource = () =>
      model.setValue(model.getValue().replace("sunny clearing", "exported clearing"));
  });
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await page.evaluate(() => {
    (window as unknown as { editExportSource(): void }).editExportSource();
  });
  await downloadFromSettings(page, true);
  await expect.poll(() => downloads.length).toBe(1);
  await page.screenshot({ path: test.info().outputPath("studio-draft-backup.png") });
  const readDownload = async (index: number) =>
    new Uint8Array(await readFile((await downloads[index]!.path())!));
  const downloaded = await readGameZip(await readDownload(0));
  expect(
    downloaded.project?.workspace?.documents.find((part) => part.key === key)?.content,
  ).toEqual({ type: "text", text: accepted });
  expect(
    downloaded.project?.recoveryDraft?.documents.find((part) => part.key === key)?.content,
  ).toEqual({ type: "text", text: unfinished });

  await downloadFromSettings(page, false);
  await expect.poll(() => downloads.length).toBe(2);
  const playable = await readDownload(1);
  expect((await readZipEntries(playable)).has("PROJECT.JSON")).toBe(false);
  const publicGame = await readGameZip(playable);
  for (const [name, bytes] of Object.entries(publicGame.files))
    expect(bytes).toEqual(downloaded.files[name]);

  // Home has no editor session to tell it about the saved draft.
  await page.goto("/");
  const dialog = await openGameDownload(page, savedGameCard(page, "Export boundary"));
  await dialog.getByTestId("download-library-game").click();
  await expect.poll(() => downloads.length).toBe(3);
  const backup = await readGameZip(await readDownload(2));
  expect(backup.project?.recoveryDraft?.documents).toEqual(
    downloaded.project?.recoveryDraft?.documents,
  );
  await page.screenshot({ path: test.info().outputPath("home-draft-backup.png") });

  const clean = await browser.newContext({ baseURL: baseURL! });
  try {
    const restored = await clean.newPage();
    await isolateStorage(restored);
    await restored.goto("/");
    await restored.getByTestId("game-zip-input").setInputFiles((await downloads[2]!.path())!);
    await savedGameCard(restored, "Export boundary").getByTestId("btn-resume-cached").click();
    await openWorkspaceLogic(restored);
    await expect.poll(() => workspaceDocument(restored, key)).toBe(unfinished);
    expect(await runningWorkspaceDocument(restored, key)).toBe(accepted);
    await restored.screenshot({ path: test.info().outputPath("imported-draft.png") });
    await workspaceUpdated(restored);
    await expect.poll(() => runningWorkspaceDocument(restored, key)).toBe(unfinished);
    await restored.reload();
    await openWorkspaceLogic(restored);
    await expect.poll(() => workspaceDocument(restored, key)).toBe(unfinished);
  } finally {
    await clean.close();
  }
});

test("Home warns when a second tab holds a newer draft than the recovery journal @webkit-desktop", async ({
  page,
  context,
}) => {
  const title = "Two-tab backup";
  const key = "logic:1";
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(title);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await workspaceSaved(page);
  await openWorkspaceLogic(page);
  await refuseDraftWrites(page, "Injected draft write refusal");
  const first = 'print("Earlier draft"); return;';
  const latest = 'print("Latest draft"); return;';
  const mac = await page.evaluate(() => navigator.userAgent.includes("Macintosh"));
  const edit = async (source: string) => {
    await focusWorkspaceLogic(page);
    await page.keyboard.press(mac ? "Meta+a" : "Control+a");
    await pasteWorkspaceLogic(page, source);
    await expect.poll(() => workspaceDocument(page, key)).toBe(source);
  };
  await edit(first);
  const draftJournal = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((name) => name.startsWith("monotio_agi.part-drafts/"))
        .map((name) => localStorage.getItem(name)),
    );
  await expect.poll(draftJournal).toEqual([expect.stringContaining("Earlier draft")]);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("monotio_agi.part-drafts/"))
        throw new DOMException("Injected journal quota", "QuotaExceededError");
      set.call(this, key, value);
    };
  });
  await edit(latest);
  await expect.poll(draftJournal).toEqual([expect.stringContaining("Earlier draft")]);

  const home = await context.newPage();
  await home.goto("/");
  const dialog = await openGameDownload(home, savedGameCard(home, title));
  const homeDownload = home.waitForEvent("download");
  await dialog.getByTestId("download-library-game").click();
  const homeZip = await openDownloadedZip(homeDownload);
  expect(homeZip.backupWarning).toMatch(/incomplete/i);
  expect(homeZip.project?.recoveryDraft).toBeUndefined();
  await expect(dialog.getByTestId("download-error")).toContainText(/download.*from Create/i);
  await home.screenshot({ path: test.info().outputPath("home-unconfirmed-draft.png") });

  const studioDownload = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const studioZip = await openDownloadedZip(studioDownload);
  expect(studioZip.project?.recoveryDraft?.documents).toEqual([
    expect.objectContaining({ key, content: { type: "text", text: latest } }),
  ]);
  expect(await draftJournal()).toEqual([expect.stringContaining("Earlier draft")]);
});

test("a test recorded in a ready-made game leaves its Project file whole", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  if (!(await page.getByTestId("btn-record-test").isVisible()))
    await panel.getByRole("button", { name: "Agent settings", exact: true }).click();
  await page.getByTestId("btn-record-test").click();
  await expect(page.getByTestId("recording-bar")).toBeVisible();
  await page.getByTestId("record-stop").click();
  await page.getByTestId("record-name").fill("Stand still");
  await page.getByTestId("record-save").click();
  await expect(page.getByTestId("record-result")).toContainText("8 game tests saved");
  // The test made your own copy, and the game that runs is still the original.
  await expect(page.getByTestId("copy-created-note")).toBeVisible();

  await enterPlayMode(page);
  await openWorldMap(page, "create");
  const map = page.getByTestId("world-map");
  await openWorldRoom(map, 1);
  await page.getByTestId("map-note").fill("Ask about the elevator");
  await page.getByTestId("map-note").press("Tab");
  await map.getByTestId("map-close").click();
  await enterCreateMode(page);
  await openWorkspaceLogic(page);
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(" // Mine.");
  await workspaceSaved(page);

  const download = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const archive = await openDownloadedZip(download);
  expect(archive.map?.notes["1"]).toBe("Ask about the elevator");
  expect(JSON.stringify(archive.project?.recoveryDraft)).toContain("Mine.");
  expect(archive.backupWarning).toBeUndefined();
});

test("a Project file opens without a save slot that the game has outgrown, and says which", async ({
  page,
  browser,
  baseURL,
}) => {
  const title = "Moved picture";
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(title);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await workspaceSaved(page);

  // Save in slot 1, in the game itself.
  await enterPlayMode(page);
  await waitForRoom(page, 1);
  await waitForCycles(page, 2);
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("F5");
  await expect.poll(() => screenText(page)).toContain("Save game");
  await page.keyboard.press("Enter");
  await page.getByTestId("input-line").fill("Clearing");
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page)).toContain("Save in slot 1?");
  await page.keyboard.press("Enter");
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage).some((name) => name.startsWith("monotio_agi.saves.")),
      ),
    )
    .toBe(true);

  // The room's PICTURE gets another number, which the saved position does not know.
  await enterCreateMode(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await page.getByTestId("workspace-more").click();
  await page.getByRole("menuitem", { name: "Change number…", exact: true }).click();
  const change = page.getByRole("dialog", { name: "Change number", exact: true });
  await change.getByLabel("Number", { exact: true }).fill("17");
  await change.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(change).toBeHidden();
  await workspaceSaved(page);

  const download = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const path = (await (await download).path())!;
  expect((await readZipEntries(new Uint8Array(await readFile(path)))).has("SAVES/SG.1")).toBe(true);

  const clean = await browser.newContext({ baseURL: baseURL! });
  try {
    const other = await clean.newPage();
    await isolateStorage(other);
    await other.goto("/");
    await other.getByTestId("game-zip-input").setInputFiles(path);
    await expect(other.getByTestId("game-import-ready")).toContainText(
      "Left out, because this game cannot open them: save slot 1. Keep the original ZIP to keep them.",
    );
    await other.screenshot({ path: test.info().outputPath("left-out-slot.png") });
    await savedGameCard(other, title).getByTestId("btn-resume-cached").click();
    await waitForRoom(other, 1);
  } finally {
    await clean.close();
  }
});
