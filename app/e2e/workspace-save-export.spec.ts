import { readFile } from "node:fs/promises";
import type { Download } from "@playwright/test";
import { expect, keepDetectedProfile, test } from "./test.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import {
  downloadFromSettings,
  isolateStorage,
  openGameDownload,
  openGameOptions,
  savedGameCard,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import {
  openWorkspaceLogic,
  runningWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";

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
    await keepDetectedProfile(restored);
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
