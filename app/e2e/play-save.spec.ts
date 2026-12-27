import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { testProjectId } from "../test/identity.ts";
import { DEADLINES } from "./deadlines.ts";
import { configureAi, isolateStorage, textHook } from "./engineProbe.ts";
import { refuseSaves, walkEast } from "./roomGenerationShared.ts";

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

async function barLayoutIssues(page: Page): Promise<string[]> {
  return page.locator(".play-bar:visible").evaluate((bar) => {
    const issues: string[] = [];
    if (document.scrollingElement && document.scrollingElement.scrollWidth > window.innerWidth + 1)
      issues.push(
        `horizontal overflow (${document.scrollingElement.scrollWidth} > ${window.innerWidth})`,
      );
    const barBox = bar.getBoundingClientRect();
    const saved = bar.querySelector<HTMLElement>("[data-testid='workspace-saved']");
    if (!saved) return ["missing workspace-saved"];
    const savedBox = saved.getBoundingClientRect();
    if (savedBox.width <= 0 || savedBox.height <= 0) issues.push("workspace-saved has zero size");
    if (savedBox.left < barBox.left - 1 || savedBox.right > barBox.right + 1)
      issues.push("workspace-saved outside play-bar");
    const peers = bar.querySelectorAll<HTMLElement>(
      "[data-testid='btn-exit'], .play-bar__game, .play-bar__modes, .play-bar__actions",
    );
    for (const peer of peers) {
      const box = peer.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      if (
        savedBox.left < box.right - 1 &&
        box.left < savedBox.right - 1 &&
        savedBox.top < box.bottom - 1 &&
        box.top < savedBox.bottom - 1
      ) {
        issues.push(`workspace-saved overlaps ${peer.className || peer.dataset["testid"]}`);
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

    test(`Play shows Could not save. Retry when storage refuses a stub Agent change, retries cleanly and persists across reload ${tag}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await openPlayProject(page, `play-save-${width}`);
      // Nothing new shows in Play while all is well.
      await expect(page.getByTestId("workspace-saved")).toHaveCount(0);
      await expect(page.getByTestId("parts-list")).toHaveCount(0);

      await openProjectInPlay(page);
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

      const saved = page.getByTestId("workspace-saved");
      await expect(saved).toBeVisible();
      await expect(saved).toHaveText("Could not save. Retry");
      await expect(page.getByTestId("download-unsaved-edits")).toBeVisible();
      expect(await barLayoutIssues(page)).toEqual([]);

      // The refused save error stays out of the unread error log.
      const loggedErrors = await page.evaluate(() =>
        (
          (window as unknown as { __AGI_TRACE__?: { kind: string; detail: string }[] })
            .__AGI_TRACE__ ?? []
        ).filter((entry) => entry.kind === "error" && /could not save/i.test(entry.detail)),
      );
      expect(loggedErrors).toEqual([]);

      await page.screenshot({ path: test.info().outputPath(`play-save-${width}.png`) });

      // Full screen keeps the sign visible while the save is refused.
      if (width === 1280) {
        await page.getByTestId("fullscreen").click();
        await expect(page.locator(".app-container")).toHaveClass(/\bis-fullscreen\b/);
        await expect(saved).toBeVisible();
        await expect(saved).toHaveText("Could not save. Retry");
        await expect.poll(async () => (await textHook(page)).modal).toBe("print");
        await page.getByTestId("fullscreen").click();
        await expect(page.locator(".app-container")).not.toHaveClass(/\bis-fullscreen\b/);
      }

      // Leaving or reloading asks while the change is not stored.
      expect(await asksBeforeUnload(page)).toBe(true);
      if (width === 1280) {
        const question = page.waitForEvent("dialog");
        await page.close({ runBeforeUnload: true });
        const dialog = await question;
        expect(dialog.type()).toBe("beforeunload");
        await dialog.dismiss();
      }

      // Retry after storage works again stores the game and clears the sign and close warning.
      await storage.makeSpace();
      await saved.click();
      await expect(saved).toHaveCount(0, { timeout: DEADLINES.save });
      await expect(page.getByTestId("download-unsaved-edits")).toHaveCount(0);
      await expect.poll(() => asksBeforeUnload(page), { timeout: DEADLINES.save }).toBe(false);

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
      ).toBeVisible({
        timeout: DEADLINES.project,
      });
      if (await page.getByTestId("btn-resume-cached").isVisible()) {
        await page.getByTestId("btn-resume-cached").click();
        await expect(page.locator(".game-surface:visible")).toBeVisible({
          timeout: DEADLINES.project,
        });
      }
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
