import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { openContainer } from "../../src/container/container.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { testProjectId } from "../test/identity.ts";
import { DEADLINES } from "./deadlines.ts";
import { configureAi, isolateStorage, textHook } from "./engineProbe.ts";
import { refuseSaves, walkEast } from "./roomGenerationShared.ts";
import { expect, test } from "./test.ts";

async function openPlayProject(page: Page, name: string): Promise<void> {
  const session = new AgentSession(
    { provider: "stub", apiKey: "", model: "offline-stub" },
    () => {},
  );
  const resources = await session.startGenesis("A clearing and a hall.");
  const zip = await buildProjectZip({
    projectId: testProjectId(name),
    title: "Play save proof",
    authoredAt: "",
    provider: "stub",
    model: "offline-stub",
    ...resources,
    roomGeneration: true,
    authoringState: session.getAuthoringState(),
  });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.getByTestId("game-zip-input").setInputFiles({
    name: `${name}.zip`,
    mimeType: "application/zip",
    buffer: Buffer.from(zip),
  });
  const rooms = page.getByRole("switch", {
    name: "AI makes new rooms when the hero walks into one",
    exact: true,
  });
  await rooms.click();
  await expect(rooms).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.locator(".game-surface:visible")).toBeVisible({ timeout: DEADLINES.project });
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  const input = page.getByTestId("input-line");
  await input.focus();
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
}

async function openProjectInPlay(page: Page): Promise<void> {
  // Opening the Agent in Play opens the project session without mounting Create.
  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("agent-message")).toBeVisible({ timeout: DEADLINES.project });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as { __AGI_PROJECT__?: { getSession(): unknown } }
          ).__AGI_PROJECT__?.getSession() !== null,
      ),
    )
    .toBe(true);
  await page.getByTestId("agent-panel-close").first().click();
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
}

async function rowLayoutIssues(page: Page): Promise<string[]> {
  return page.getByTestId("history-unsaved").evaluate((row) => {
    const issues: string[] = [];
    if (document.scrollingElement && document.scrollingElement.scrollWidth > window.innerWidth + 1)
      issues.push(
        `horizontal overflow (${document.scrollingElement.scrollWidth} > ${window.innerWidth})`,
      );
    const rowBox = row.getBoundingClientRect();
    if (rowBox.left < -1 || rowBox.right > window.innerWidth + 1)
      issues.push("history-unsaved outside viewport");
    const items = [...row.querySelectorAll<HTMLElement>("p, button")].map((el) => ({
      name: el.textContent?.trim() ?? el.tagName,
      box: el.getBoundingClientRect(),
    }));
    for (const [index, a] of items.entries()) {
      if (a.box.width <= 0 || a.box.height <= 0) issues.push(`${a.name} has zero size`);
      for (const b of items.slice(index + 1)) {
        if (
          a.box.left < b.box.right - 1 &&
          b.box.left < a.box.right - 1 &&
          a.box.top < b.box.bottom - 1 &&
          b.box.top < a.box.bottom - 1
        ) {
          issues.push(`${a.name} overlaps ${b.name}`);
        }
      }
    }
    return issues;
  });
}

async function asksBeforeUnload(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

for (const [width, height, tag] of [
  [1280, 720, "@webkit-desktop"],
  [390, 844, "@phone"],
] as const) {
  test.describe(`Play refused save at ${width}×${height}`, () => {
    test.use({ hasTouch: width === 390 });

    test(`Play shows one notice with Retry and Download game when storage refuses a stub Agent change ${tag}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await openPlayProject(page, `play-save-${width}`);
      // Nothing new shows in Play while all is well.
      await expect(page.getByTestId("history-unsaved")).toHaveCount(0);
      await expect(page.getByTestId("workspace-saved")).toHaveCount(0);
      await expect(page.getByTestId("parts-list")).toHaveCount(0);

      await openProjectInPlay(page);
      await expect(page.getByTestId("history-unsaved")).toHaveCount(0);
      await expect(page.getByTestId("workspace-saved")).toHaveCount(0);
      await expect(page.getByTestId("parts-list")).toHaveCount(0);
      expect(await asksBeforeUnload(page)).toBe(false);

      const storage = await refuseSaves(page);
      await walkEast(page);
      // Room 2 enters the game with its opening text on screen, unpaused and without a dialog.
      await expect
        .poll(async () => (await textHook(page)).room, { timeout: DEADLINES.agent })
        .toBe(2);
      await expect.poll(async () => (await textHook(page)).modal).toBe("print");
      expect((await textHook(page)).paused).toBe(false);
      await expect(page.locator("dialog[open]")).toHaveCount(0);

      // One row says it once: no bar chip, no duplicate Retry, no timeline sentence beside it.
      const row = page.getByTestId("history-unsaved");
      await expect(row).toBeVisible();
      await expect(row).toContainText("Could not save.");
      await expect(row).not.toContainText("Play keeps recording");
      await expect(page.getByTestId("workspace-saved")).toHaveCount(0);
      await expect(page.getByTestId("download-unsaved-edits")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(1);
      const retry = row.getByTestId("history-retry");
      const downloadButton = row.getByRole("button", { name: "Download game", exact: true });
      await expect(retry).toBeVisible();
      await expect(downloadButton).toBeVisible();
      expect(await rowLayoutIssues(page)).toEqual([]);

      // The refused save error stays out of the unread error log.
      const loggedErrors = await page.evaluate(() =>
        (
          (window as unknown as { __AGI_TRACE__?: { kind: string; detail: string }[] })
            .__AGI_TRACE__ ?? []
        ).filter((entry) => entry.kind === "error" && /could not save/i.test(entry.detail)),
      );
      expect(loggedErrors).toEqual([]);

      await page.screenshot({ path: test.info().outputPath(`play-save-${width}.png`) });

      // Full screen keeps the notice visible while the save is refused and game text is on screen.
      if (width === 1280) {
        await page.getByTestId("fullscreen").click();
        await expect(page.locator(".app-container")).toHaveClass(/\bis-fullscreen\b/);
        await expect(page.locator(".play-bar")).toBeHidden();
        await expect(row).toBeVisible();
        await expect(row).toContainText("Could not save.");
        await expect(retry).toBeVisible();
        await expect(downloadButton).toBeVisible();
        await expect.poll(async () => (await textHook(page)).modal).toBe("print");
        await page.getByTestId("fullscreen").click();
        await expect(page.locator(".app-container")).not.toHaveClass(/\bis-fullscreen\b/);
      }

      // Download game exports a ZIP holding the refused room 2 change.
      const downloadPromise = page.waitForEvent("download");
      await downloadButton.click();
      const download = await downloadPromise;
      const archive = await readGameZip(new Uint8Array(await readFile((await download.path())!)));
      expect(
        openContainer(new Map(Object.entries(archive.files))).getResource("logic", 2),
      ).not.toBeNull();
      expect(archive.project?.workspace?.documents.some((doc) => doc.key === "logic:2")).toBe(true);

      // Leaving or reloading asks while the change is not stored.
      expect(await asksBeforeUnload(page)).toBe(true);
      if (width === 1280) {
        const question = page.waitForEvent("dialog");
        await page.close({ runBeforeUnload: true });
        const dialog = await question;
        expect(dialog.type()).toBe("beforeunload");
        await dialog.dismiss();
      }

      // Retry after storage works again stores the project and timeline, clearing the sign and close warning.
      await storage.makeSpace();
      await retry.click();
      await expect(row).not.toContainText("Could not save.", { timeout: DEADLINES.save });
      await expect(downloadButton).toHaveCount(0);
      await expect.poll(() => asksBeforeUnload(page), { timeout: DEADLINES.save }).toBe(false);
      await expect
        .poll(
          async () => {
            if ((await retry.isVisible()) && (await retry.isEnabled()))
              await retry.click().catch(() => {});
            return await row.count();
          },
          { timeout: DEADLINES.save },
        )
        .toBe(0);
      await expect(row).toHaveCount(0);

      // Verify Retry stored room 2 in IndexedDB before reloading.
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const { loadAuthoredGame } = await import("/src/project/gameStorage.ts");
            const id = decodeURIComponent(location.hash.slice(location.hash.indexOf("/") + 1));
            const stored = await loadAuthoredGame(id as Parameters<typeof loadAuthoredGame>[0]);
            return stored?.workspace
              ? JSON.stringify(stored.workspace).includes('"logic:2"')
              : false;
          }),
        )
        .toBe(true);

      await page.reload();
      await expect(
        page.locator(".game-surface:visible, [data-testid='btn-resume-cached']").first(),
      ).toBeVisible({ timeout: DEADLINES.project });
      if (await page.getByTestId("btn-resume-cached").isVisible()) {
        await page.getByTestId("btn-resume-cached").click();
        await expect(page.locator(".game-surface:visible")).toBeVisible({
          timeout: DEADLINES.project,
        });
      }
      await expect(page.getByTestId("history-unsaved")).toHaveCount(0);
      await expect(page.getByTestId("workspace-saved")).toHaveCount(0);
      // Room 2 persisted in storage and loads directly (or on walking east with no generation).
      if ((await textHook(page)).room !== 2) {
        if ((await textHook(page)).modal === "print") {
          const input = page.getByTestId("input-line");
          await input.focus();
          await input.press("Enter");
          await expect.poll(async () => (await textHook(page)).modal).toBe(null);
        }
        await walkEast(page);
      }
      await expect.poll(async () => (await textHook(page)).room).toBe(2);
      await expect(page.getByTestId("room-generation")).toHaveCount(0);
    });
  });
}

test("Refused Create draft keeps Download unsaved edits visible in Play @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openPlayProject(page, "play-save-create-draft");
  await page.getByRole("radio", { name: "Create" }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible({ timeout: DEADLINES.project });
  await refuseSaves(page);
  await page.getByTestId("part-notes").click();
  const editor = page.locator("textarea:visible").first();
  await expect(editor).toBeVisible();
  await editor.fill("Refused note from Create");
  await expect(page.getByTestId("download-unsaved-edits")).toBeVisible({ timeout: DEADLINES.save });

  await page.getByRole("radio", { name: "Play" }).click();
  await expect(page.getByTestId("parts-list")).toBeHidden();
  const downloadEdits = page.getByTestId("download-unsaved-edits");
  await expect(downloadEdits).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await downloadEdits.click();
  const entries = await readZipEntries(
    new Uint8Array(await readFile((await (await downloadPromise).path())!)),
  );
  expect(entries.has("UNSAVED-EDITS/NOTES.TXT")).toBe(true);
});
