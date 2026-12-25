import { decodeHostImage, decodeSave } from "../../src/runtime/persistence.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { readFile } from "node:fs/promises";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { promptGame } from "./promptGame.ts";
import {
  downloadFromSettings,
  gameHint,
  isolateStorage,
  openGameOptions,
  savedGameCard,
  textHook,
  waitForCycles,
} from "./engineProbe.ts";

async function boot(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  // The worker's existing readiness check precedes the room assertion.
  await waitForCycles(page, 3);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
}

/** The stored game's tape becomes the pre-1.0 whole-tape layout; returns its key. */
function makeTimelineOld(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("monotio-agi-projects");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const store = open.result.transaction("projects", "readwrite").objectStore("projects");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            const head = (keys.result as string[]).find(
              (k) => k.startsWith("history/") && k.split("/").length === 2,
            )!;
            store.put({
              format: "monotio.agi.history",
              version: 1,
              projectId: head,
              recording: { segments: [] },
              committed: {},
            });
            resolve(head);
          };
        };
      }),
  );
}

async function download(page: Page) {
  const pending = page.waitForEvent("download");
  await downloadFromSettings(page, true);
  const path = (await (await pending).path())!;
  const bytes = new Uint8Array(await readFile(path));
  return { path, opened: await readGameZip(bytes), files: await readZipEntries(bytes) };
}

test("healthy development backup contains replay history and a complete report", async ({
  page,
}) => {
  await boot(page);
  const result = await download(page);
  expect(result.opened.progress?.autosave?.room).toBe(1);
  expect(result.opened.history?.recording.segments.length).toBeGreaterThan(0);
  expect(result.files.has("HISTORY-RECOVERY.JSON")).toBe(false);
  expect(JSON.parse(new TextDecoder().decode(result.files.get("BACKUP.JSON"))).complete).toBe(true);
  await expect(page.getByTestId("export-refusal")).toBeHidden();
});

test("blocked stores still download current game and progress entry with explicit recovery history", async ({
  page,
  browser,
}) => {
  await boot(page);
  const spawn = (await textHook(page)).egoX;
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(spawn + 12);
  await page.keyboard.press("ArrowRight");
  await waitForCycles(page, 2);
  const before = await textHook(page);
  await page.evaluate(() => {
    IDBDatabase.prototype.transaction = function () {
      throw new Error("Injected database denial");
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("monotio_agi.autosave.")) throw new Error("Injected autosave denial");
      return setItem.call(this, key, value);
    };
  });
  const result = await download(page);
  expect(result.opened.files["LOGDIR"]).toBeDefined();
  expect(result.opened.progress?.autosave?.cycle).toBeGreaterThanOrEqual(before.cycle);
  expect(result.opened.progress?.autosave?.room).toBe(1);
  expect(result.files.has("HISTORY-RECOVERY.JSON")).toBe(true);
  const report = JSON.parse(new TextDecoder().decode(result.files.get("BACKUP.JSON")));
  expect(report.complete).toBe(false);
  expect(report.notes.join(" ")).toContain("could not be read");
  expect(result.opened.backupWarning).toContain("Keep the original ZIP");
  await expect(page.getByTestId("export-refusal")).toContainText("Downloaded the game.");
  // The download captures a worker checkpoint after the last displayed frame.
  const checkpoint = decodeSave(
    decodeHostImage(new Uint8Array(Buffer.from(result.opened.progress!.autosave!.image, "base64")))
      .image,
    PROFILES[result.opened.profile ?? "2.936"],
  );
  const downloadedX = checkpoint.objects[0]!.x;
  const fresh = await browser.newContext();
  try {
    const imported = await fresh.newPage();
    await imported.goto("/");
    await imported.getByTestId("game-zip-input").setInputFiles(result.path);
    await expect(imported.getByText(/added to your library.*Keep the original ZIP/)).toBeVisible();
    await imported.getByTestId("btn-resume-cached").click();
    await expect.poll(async () => (await textHook(imported)).room).toBe(1);
    await expect.poll(async () => (await textHook(imported)).egoX).toBe(downloadedX);
  } finally {
    await fresh.close();
  }
});

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test.describe(`History download ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });
    test("an unreadable history manifest produces a visible incomplete-download notice", async ({
      page,
      browserName,
    }) => {
      await boot(page);
      await expect(page.locator(".game-surface:visible")).toBeVisible();
      const before = await page.screenshot({
        path: test.info().outputPath(`history-before-${width}.png`),
        animations: "disabled",
        scale: "css",
      });
      await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
          if (typeof key === "string" && key.startsWith("history/"))
            throw new Error("Injected history read failure");
          return get.call(this, key);
        };
      });
      const result = await download(page);
      expect(result.files.has("BACKUP.JSON")).toBe(true);
      expect(result.opened.history).toBeUndefined();
      expect(result.opened.progress?.autosave?.room).toBe(1);
      const notice = page.getByTestId("export-refusal");
      await expect(notice).toBeVisible();
      await expect(notice).toContainText(
        "Saved play history could not be read: Injected history read failure",
      );
      const report = JSON.parse(new TextDecoder().decode(result.files.get("BACKUP.JSON")));
      expect(report.notes.join(" ")).toContain("Injected history read failure");
      const after = await page.screenshot({
        path: test.info().outputPath(`history-after-${width}.png`),
        animations: "disabled",
        scale: "css",
      });
      if (process.env["CI"] && browserName === "webkit" && width === 390) {
        console.log(`HISTORY_BEFORE_SHOT:${before.toString("base64")}`);
        console.log(`HISTORY_AFTER_SHOT:${after.toString("base64")}`);
      }
    });
  });
}

test("Exit keeps the game playable after history failure and succeeds after storage recovers", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    (window as unknown as { refuseHistory: boolean }).refuseHistory = true;
    IDBObjectStore.prototype.put = function (value, key) {
      const recordKey = (value as { projectId?: string }).projectId;
      if (
        (window as unknown as { refuseHistory: boolean }).refuseHistory &&
        recordKey?.startsWith("history/")
      )
        throw new Error("Injected history write refusal");
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
  });
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-exit").click();
  // One sentence and a choice, not a refusal: the game itself is saved.
  await expect(page.getByTestId("eject-history")).toContainText(
    "This session's rewind timeline is not saved yet.",
    { timeout: 15_000 },
  );
  await expect(page.getByTestId("eject-leave-without-timeline")).toBeVisible();
  await expect(page.getByTestId("eject-keep-backup")).toBeVisible();
  expect((await textHook(page)).autosave).toBeGreaterThan(0);
  await page.getByTestId("eject-stay").click();
  await expect(page.getByTestId("eject-history")).toBeHidden();
  await waitForCycles(page, 2);
  await page.evaluate(() => {
    (window as unknown as { refuseHistory: boolean }).refuseHistory = false;
  });
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-exit").click();
  // Back on the shelf, the tutorial's card offers the checkpoint.
  await expect(page.getByTestId("catalog-play-adventure-department")).toHaveText("Resume", {
    timeout: 15_000,
  });
});

// Rule: Reload in the notice about the app leaves only when this session's play history is
// stored, as Exit does. While it cannot be stored the page stays, says why and the game plays on.
test("Reload for a new version stays while play history cannot be stored, and leaves once it can", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const probe = window as unknown as { refuseHistory: boolean; stayed: boolean };
    probe.refuseHistory = probe.stayed = true;
    IDBObjectStore.prototype.put = function (value, key) {
      if (
        probe.refuseHistory &&
        (value as { projectId?: string }).projectId?.startsWith("history/")
      )
        throw new Error("Injected history write refusal");
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
    // A part of the app that fails to load raises the notice.
    window.dispatchEvent(new Event("vite:preloadError"));
  });
  const notice = page.getByTestId("stale-version-notice");
  const reload = notice.getByRole("button", { name: "Reload", exact: true });
  await reload.click();
  await expect(page.getByTestId("stale-version-problem")).toHaveText(
    "Your latest work isn't saved yet. This session's rewind timeline could not be saved. Try Reload again, or reload the page yourself to leave without the timeline.",
    { timeout: 15_000 },
  );
  await page.screenshot({
    path: test.info().outputPath("reload-history-unsaved.png"),
    animations: "disabled",
  });
  // The page is the one that was open, and the game plays on.
  expect(await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true);
  await waitForCycles(page, 2);

  await page.evaluate(() => {
    (window as unknown as { refuseHistory: boolean }).refuseHistory = false;
  });
  const reloaded = page.waitForEvent("load", { timeout: 20_000 });
  await reload.click();
  await reloaded;
  // The new page opens the game again, and nothing is owed to storage.
  await waitForCycles(page, 2);
  await expect(page.getByTestId("history-unsaved")).toBeHidden();
  await expect(page.getByTestId("stale-version-notice")).toBeHidden();
});

/** A game that waits for an answer, so its position cannot be saved, beside a timeline it cannot extend. */
async function askBesideAnOldTimeline(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "prompt.zip",
    mimeType: "application/zip",
    buffer: promptGame(),
  });
  const play = savedGameCard(page, "prompt").getByTestId("btn-resume-cached");
  await play.click();
  await waitForCycles(page, 3);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-exit").click();
  await expect(play).toBeVisible({ timeout: 15_000 });
  await makeTimelineOld(page);
  await play.click();
  await expect(page.getByTestId("history-blocked")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("input-line").fill("look");
  await page.getByTestId("input-line").press("Enter");
  await expect(await gameHint(page, "prompt-hint")).toBeVisible();
}

// Rule: Exit asks before it leaves when neither the position nor the play history holds the latest play.
test("Exit asks while neither the position nor the timeline can be stored", async ({ page }) => {
  await askBesideAnOldTimeline(page);
  const exit = async () => {
    await openGameOptions(page, "settings-menu");
    await page.getByTestId("btn-exit").click();
  };
  await exit();
  await expect(page.getByTestId("eject-history")).toContainText(
    "This session's rewind timeline is not saved yet.",
    { timeout: 15_000 },
  );
  await page.screenshot({
    path: test.info().outputPath("exit-neither-saved.png"),
    animations: "disabled",
  });
  await page.getByTestId("eject-stay").click();
  await expect(await gameHint(page, "prompt-hint")).toBeVisible();

  await exit();
  await page.getByTestId("eject-leave-without-timeline").click();
  await expect(savedGameCard(page, "prompt").getByTestId("btn-resume-cached")).toBeVisible({
    timeout: 15_000,
  });
});

// Rule: Reload leaves only when the game's position or its play history holds the latest play.
test("Reload for a new version stays while neither the position nor the timeline can be stored", async ({
  page,
}) => {
  await askBesideAnOldTimeline(page);
  await page.evaluate(() => {
    (window as unknown as { stayed: boolean }).stayed = true;
    window.dispatchEvent(new Event("vite:preloadError"));
  });
  const reload = page
    .getByTestId("stale-version-notice")
    .getByRole("button", { name: "Reload", exact: true });
  await reload.click();
  await expect(page.getByTestId("stale-version-problem")).toHaveText(
    "Your latest work isn't saved yet. This session's rewind timeline could not be saved. Try Reload again, or reload the page yourself to leave without the timeline.",
    { timeout: 15_000 },
  );
  expect(await page.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true);

  // Once the question is answered the position can be saved, and Reload leaves.
  await page.keyboard.type("7");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("prompt-hint")).toBeHidden();
  const reloaded = page.waitForEvent("load", { timeout: 20_000 });
  await reload.click();
  await reloaded;
});

test("a stored timeline this version cannot extend says so once, never blocks Exit, and a new timeline can start", async ({
  page,
}) => {
  const play = page.getByTestId("catalog-play-adventure-department");
  const exit = async () => {
    await openGameOptions(page, "settings-menu");
    await page.getByTestId("btn-exit").click();
    await expect(play).toHaveText("Resume", { timeout: 15_000 });
  };
  await boot(page);
  await exit();
  // Between sessions, the game's tape becomes the pre-1.0 whole-tape layout.
  const key = await makeTimelineOld(page);
  await play.click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  // The session's first batch meets the old record: one calm, permanent message.
  await expect(page.getByTestId("history-blocked")).toHaveText(
    /^Your game is saved\. This session's rewind timeline can't be stored: an older timeline for this game is in a format this version can't extend\./,
    { timeout: 20_000 },
  );
  await expect(page.getByTestId("history-unsaved")).toBeHidden();
  // Nothing about the refused tape holds Exit; the next session says it again.
  await exit();
  await play.click();
  await expect(page.getByTestId("history-blocked")).toBeVisible({ timeout: 20_000 });

  // Start a new timeline, confirmed: the session's tape lands there.
  await page.getByTestId("history-new-timeline").click();
  await page.getByTestId("history-new-timeline-confirm").click();
  await expect(page.getByTestId("history-blocked")).toBeHidden();
  const stored = () =>
    page.evaluate(
      (head) =>
        new Promise<{ old: unknown; next: unknown }>((resolve) => {
          const open = indexedDB.open("monotio-agi-projects");
          open.onsuccess = () => {
            const store = open.result.transaction("projects").objectStore("projects");
            const old = store.get(head);
            const next = store.get(`${head}/next`);
            next.onsuccess = () => resolve({ old: old.result, next: next.result });
          };
        }),
      key,
    );
  await expect
    .poll(async () => ((await stored()).next as { segments?: unknown[] })?.segments?.length ?? 0)
    .toBeGreaterThan(0);
  // The old record is kept exactly as it was, for the release that wrote it.
  expect((await stored()).old).toEqual({
    format: "monotio.agi.history",
    version: 1,
    projectId: key,
    recording: { segments: [] },
    committed: {},
  });
  await exit();
});

test("unreadable saved slots are reported even when current progress entry and history are available", async ({
  page,
}) => {
  await boot(page);
  await page.evaluate(() => {
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("monotio_agi.saves.")) throw new Error("Injected slot read refusal");
      return getItem.call(this, key);
    };
  });
  const result = await download(page);
  expect(result.opened.progress?.autosave?.room).toBe(1);
  expect(result.opened.history).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(result.files.get("BACKUP.JSON"))).complete).toBe(
    false,
  );
  await expect(page.getByTestId("export-refusal")).toContainText(
    "saved play positions could not be read",
  );
});
