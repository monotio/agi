import type { Download } from "@playwright/test";
import { isolateStorage, openGameDownload, savedGameCard, workspaceSaved } from "./engineProbe.ts";
import { expect, test } from "./test.ts";

test("Home keeps a refused download open and closes after a successful retry", async ({ page }) => {
  const title = "Download retry";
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
  await page.goto("/");

  const card = savedGameCard(page, title);
  const dialog = await openGameDownload(page, card);
  const id = await card.getAttribute("data-project-id");
  await page.evaluate((id) => {
    const get = IDBObjectStore.prototype.get;
    let refuse = true;
    IDBObjectStore.prototype.get = function (key) {
      if (refuse && this.name === "projects" && key === id)
        throw new DOMException("Injected read refusal", "InvalidStateError");
      return get.call(this, key);
    };
    Object.assign(window, { allowProjectRead: () => (refuse = false) });
  }, id);
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  const projectFile = dialog.getByTestId("download-library-game");
  await projectFile.click();
  const error = dialog.getByTestId("download-error");
  await expect(error).toBeVisible();
  await expect(error).toContainText("Download failed");
  await expect(projectFile).toBeEnabled();
  await expect(projectFile).toContainText("Private backup with your drafts");
  expect(downloads).toHaveLength(0);
  await page.screenshot({ path: test.info().outputPath("home-download-refused.png") });

  await page.evaluate(() => (window as unknown as { allowProjectRead(): void }).allowProjectRead());
  await projectFile.click();
  await expect.poll(() => downloads.length).toBe(1);
  await expect(dialog).toBeHidden();
});
