import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  workspaceSaved,
  workspaceUpdated,
  textHook,
  openGameOptions,
  refuseDraftWrites,
  waitForRoom,
  canvasColors,
  cacheGame,
} from "./engineProbe.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { testProjectId } from "../test/identity.ts";
import { openStoredWorkspace, openWorkspaceLogic } from "./workspaceShared.ts";

const sizes = [
  { width: 1063, height: 815 },
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
/** WebKit runs the 390 layout in the phone suite and the 1063 layout in the desktop suite. */
const suites = (width: number) =>
  width === 390 ? " @phone" : width === 1063 ? " @webkit-desktop" : "";
async function start(page: Page) {
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await workspaceSaved(page);
  await waitForRoom(page, 1);
  await expect.poll(() => canvasColors(page)).toBeGreaterThan(1);
}
async function shot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}
async function originalShot(page: Page, name: string) {
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("toggle-original-aspect").click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app-container")).toHaveClass(/original-aspect/);
  await fit(page);
  await shot(page, `${name}-original`);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("toggle-original-aspect").click();
  await page.keyboard.press("Escape");
}
async function inside(page: Page, locator: Locator) {
  await expect.soft(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize()!;
  expect.soft(box).not.toBeNull();
  if (box) {
    expect.soft(box.x).toBeGreaterThanOrEqual(0);
    expect.soft(box.y).toBeGreaterThanOrEqual(0);
    expect.soft(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect.soft(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    if (await locator.isEnabled()) await locator.click({ trial: true });
  }
}
async function header(page: Page) {
  const overlaps = await page.locator(".play-bar").evaluate((bar) => {
    const controls = [...bar.querySelectorAll("button, [role=radio]")]
      .map((node) => ({
        name: node.textContent || node.getAttribute("aria-label"),
        box: node.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 0);
    return controls.flatMap((a, i) =>
      controls
        .slice(i + 1)
        .filter(
          (b) =>
            a.box.left < b.box.right &&
            b.box.left < a.box.right &&
            a.box.top < b.box.bottom &&
            b.box.top < a.box.bottom,
        )
        .map((b) => `${a.name} / ${b.name}`),
    );
  });
  expect.soft(overlaps).toEqual([]);
}
async function fit(page: Page) {
  const stage = page.locator(".stage:visible");
  await expect(stage).toBeVisible();
  await expect.soft
    .poll(async () =>
      stage.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const surface = [...node.querySelectorAll(".game-surface")].find(
          (el) => el.getBoundingClientRect().width > 0,
        )!;
        const rendered = surface.getBoundingClientRect();
        const ratio = rendered.width / rendered.height;
        return Math.abs(rendered.width - Math.floor(Math.min(box.width, box.height * ratio)));
      }),
    )
    .toBeLessThanOrEqual(1);
}
for (const size of sizes) {
  test.describe(`${size.width} workspace`, () => {
    test.use({ hasTouch: size.width === 390 });
    test(`workspace surfaces fit ${size.width}${suites(size.width)}`, async ({ page }) => {
      await page.setViewportSize(size);
      await start(page);
      await page.getByRole("radio", { name: "Play", exact: true }).click();
      await shot(page, `play-${size.width}`);
      if (size.width > 600) {
        await fit(page);
        await originalShot(page, `play-${size.width}`);
      }
      await page.getByRole("radio", { name: "Create", exact: true }).click();
      await page.getByTestId("workspace-agent").click();
      await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
      await shot(page, `agent-${size.width}`);
      if (size.width === 390) {
        const box = (await page.locator(".game-surface:visible").boundingBox())!;
        expect.soft(box.width).toBe(358);
        expect.soft(box.x).toBeGreaterThanOrEqual(0);
        expect.soft(box.x + box.width).toBeLessThanOrEqual(size.width);
        // The drawer takes the phone's whole width.
        const drawer = (await page.locator(".agent-drawer").boundingBox())!;
        expect.soft(drawer.width).toBe(size.width);
      }
      if (size.width > 600) {
        await fit(page);
        // The drawer sits beside the workspace: the stage ends where it starts.
        await expect
          .poll(() =>
            page.locator(".shell-body").evaluate((body) => {
              const stage = body.querySelector(".stage")!.getBoundingClientRect();
              const drawer = document.querySelector(".agent-drawer")!.getBoundingClientRect();
              return Math.abs(stage.right - drawer.left);
            }),
          )
          .toBeLessThanOrEqual(1);
        const drawer = (await page.locator(".agent-drawer").boundingBox())!;
        expect.soft(drawer.x + drawer.width).toBe(size.width);
      }
      if (size.width > 600) await originalShot(page, `agent-${size.width}`);
      await page.getByTestId("agent-message").fill("Add a welcome sign that answers look at sign");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByTestId("agent-review")).toBeVisible();
      await page.getByTestId("agent-approve").click();
      await expect(page.getByTestId("agent-review")).toHaveCount(0);
      await expect(page.getByTestId("agent-review-outcome").last()).toHaveText("Applied");
      await page.getByTestId("agent-review-outcome").last().scrollIntoViewIfNeeded();
      await shot(page, `approved-${size.width}`);
      expect
        .soft(await page.getByTestId("agent-review-outcome").allTextContents())
        .toContain("Applied");
      await page.getByRole("button", { name: "Undo this", exact: true }).click();
      await page.getByRole("button", { name: "Agent settings", exact: true }).click();
      await page.getByTestId("agent-auto-approve").click();
      await page.getByTestId("agent-message").fill("Add a welcome sign that answers look at sign");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("button", { name: "Undo this", exact: true })).toHaveCount(2);
      await expect(page.getByTestId("agent-review-outcome").last()).toHaveText(
        "Applied automatically",
      );
      await page.getByTestId("agent-review-outcome").last().scrollIntoViewIfNeeded();
      await shot(page, `automatic-${size.width}`);
      expect
        .soft(await page.getByTestId("agent-review-outcome").allTextContents())
        .toContain("Applied automatically");
      await page.getByTestId("agent-auto-approve").click();
      await page.getByTestId("agent-message").fill("Add a welcome sign that answers look at sign");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByTestId("agent-review")).toBeVisible();
      await page.getByTestId("agent-reject").click();
      await expect(page.getByTestId("agent-review")).toHaveCount(0);
      await expect(page.getByTestId("agent-review-outcome").last()).toHaveText("Rejected");
      await page.getByTestId("agent-review-outcome").last().scrollIntoViewIfNeeded();
      await shot(page, `rejected-${size.width}`);
      expect
        .soft(await page.getByTestId("agent-review-outcome").allTextContents())
        .toContain("Rejected");
      await page.keyboard.press("ControlOrMeta+i");
      if (size.width === 390) {
        await page.getByTestId("workspace-parts").click();
        await page.getByTestId("part-room:1:logic").click();
        await expect(
          page.getByTestId("workspace-logic-editor").locator(".monaco-editor"),
        ).toBeVisible();
      } else await openWorkspaceLogic(page);
      if (
        size.width > 600 &&
        (await page.getByTestId("workspace-focus").getAttribute("aria-pressed")) === "true"
      )
        await page.getByTestId("workspace-focus").click();
      await shot(page, `editor-${size.width}`);
      if (size.width > 600) {
        await fit(page);
        await originalShot(page, `editor-${size.width}`);
        await page.getByTestId("workspace-agent").click();
        await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
        await fit(page);
        await shot(page, `editor-agent-${size.width}`);
      }
      expect((await textHook(page)).room).toBe(1);
    });
    for (const removed of [false, true]) {
      const tab = removed
        ? "a tab whose game was removed shows actions that fit"
        : "a tab whose text could not be saved still offers Download, Reload and Exit";
      test(`${tab} ${size.width}${suites(size.width)}`, async ({ page, context }) => {
        await page.setViewportSize(size);
        await start(page);
        if (size.width === 390) await page.getByTestId("workspace-parts").click();
        await page.getByTestId("part-notes").click();
        // A phone shows the editor alone, so it has no Focus.
        if (
          size.width > 600 &&
          (await page.getByTestId("workspace-focus").getAttribute("aria-pressed")) !== "true"
        )
          await page.getByTestId("workspace-focus").click();
        await shot(page, `notes-${size.width}`);
        await expect.soft(page.getByTestId("project-tab-notes")).not.toContainText("Missing");
        if (!removed) {
          await refuseDraftWrites(page, "Storage refused the draft");
          await page.getByLabel("Game notes", { exact: true }).fill("Only in this tab");
          await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
        }
        const other = await context.newPage();
        await other.goto("/");
        if (removed)
          await other.evaluate(async () => {
            const storage = await import("/src/project/gameStorage.ts");
            await storage.clearCachedGame(storage.listCachedGames()[0]!.projectId);
          });
        else {
          await openStoredWorkspace(other, "My adventure");
          await other.getByTestId("part-notes").click();
          await other.getByLabel("Game notes", { exact: true }).fill("From the other tab");
          await workspaceUpdated(other);
        }
        await page.bringToFront();
        const note = page.getByTestId(removed ? "removed-tab-note" : "stale-tab-note");
        await expect(note).toHaveCount(1);
        await expect(note.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(note).toHaveCount(1);
        if (
          size.width > 600 &&
          (await page.getByTestId("workspace-focus").getAttribute("aria-pressed")) !== "true"
        )
          await page.getByTestId("workspace-focus").click();
        await shot(page, `${removed ? "removed" : "stale"}-focus-${size.width}`);
        await header(page);
        for (const name of ["Download unsaved edits", "Download game", "Reload", "Exit"])
          await inside(page, note.getByRole("button", { name, exact: true, includeHidden: true }));
        for (const name of ["Download unsaved edits", "Download game"]) {
          const button = note.getByRole("button", { name, exact: true, includeHidden: true });
          const download = page.waitForEvent("download");
          await button.click();
          expect((await download).suggestedFilename()).toMatch(/\.zip$/);
        }
        if (size.width > 600) {
          await page.getByTestId("workspace-focus").click();
          await shot(page, `${removed ? "removed" : "stale"}-normal-${size.width}`);
          for (const name of ["Download unsaved edits", "Download game", "Reload", "Exit"])
            await inside(
              page,
              note.getByRole("button", { name, exact: true, includeHidden: true }),
            );
        }
        if (size.width === 390) {
          await page.getByTestId("workspace-agent").click();
          await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
          await shot(page, `${removed ? "removed" : "stale"}-agent-${size.width}`);
          await page.getByTestId("agent-panel-close").click();
          await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
          for (const name of ["Download unsaved edits", "Download game", "Reload", "Exit"])
            await inside(page, note.getByRole("button", { name, exact: true }));
        }
        await note.getByRole("button", { name: "Exit", exact: true }).click();
        await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
      });
    }
  });
}

for (const size of sizes) {
  test.describe(`${size.width} workspace`, () => {
    test.use({ hasTouch: size.width === 390 });
    test(`Saving keeps the editor still and a refused save offers Download ${size.width}${suites(size.width)}`, async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.setViewportSize(size);
      await start(page);
      if (size.width === 390) await page.getByTestId("workspace-parts").click();
      await page.getByTestId("part-notes").click();
      const before = await page.getByLabel("Game notes", { exact: true }).boundingBox();
      await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        const surface = window as unknown as { refuseSave?: () => void; draftRefused?: boolean };
        surface.refuseSave = () => {
          surface.draftRefused = true;
        };
        IDBObjectStore.prototype.put = function (...args) {
          if (String((args[0] as { projectId?: string }).projectId).startsWith("part-drafts/")) {
            const pump = () => {
              if (surface.draftRefused) {
                this.transaction.abort();
                return;
              }
              this.get("__hold_draft__").onsuccess = pump;
            };
            pump();
          }
          return put.apply(this, args);
        };
      });
      await page.getByLabel("Game notes", { exact: true }).fill("Current buffer");
      await expect(page.getByTestId("workspace-saved")).toBeVisible();
      await expect(page.getByTestId("workspace-saved")).toHaveText("Draft saving…");
      await shot(page, `saving-${size.width}`);
      await expect.soft(page.getByTestId("download-unsaved-edits")).toHaveCount(0);
      expect
        .soft(await page.getByLabel("Game notes", { exact: true }).boundingBox())
        .toEqual(before);
      await expect
        .poll(() =>
          page.evaluate(() => typeof (window as unknown as { refuseSave?: () => void }).refuseSave),
        )
        .toBe("function");
      await page.evaluate(() => (window as unknown as { refuseSave(): void }).refuseSave());
      await expect(page.getByTestId("workspace-saved")).toContainText("Could not save");
      await expect(page.getByTestId("download-unsaved-edits")).toBeVisible();
      await expect(page.getByTestId("workspace-saved")).toHaveText("Could not save. Retry");
      const download = page.waitForEvent("download");
      await page.getByTestId("download-unsaved-edits").click();
      expect((await download).suggestedFilename()).toMatch(/\.zip$/);
      await shot(page, `refused-${size.width}`);
      expect(pageErrors).toEqual([]);
    });
  });
}

for (const size of sizes) {
  test(`entry and header boxes ${size.width}${suites(size.width)}`, async ({ page }) => {
    await page.setViewportSize(size);
    await isolateStorage(page);
    await agentAsksFirst(page);
    await page.goto("/");
    await configureAi(page, { provider: "stub" });
    await shot(page, `home-${size.width}`);
    await page.getByTestId("shelf-template-custom").scrollIntoViewIfNeeded();
    await shot(page, `home-cards-${size.width}`);
    await page.getByTestId("create-adventure-toggle").click();
    const choices = page.getByRole("radiogroup", { name: "Starting point" });
    await expect(choices).toBeVisible();
    await shot(page, `new-game-${size.width}`);
    await expect.soft(choices.locator('[aria-checked="true"]')).toHaveCount(0);
    await expect.soft(page.getByTestId("local-create-submit")).toBeHidden();
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByTestId("local-create-submit").click();
    await expect(page.getByTestId("input-line")).toBeEnabled();
    await workspaceSaved(page);
    await waitForRoom(page, 1);
    await shot(page, `header-${size.width}`);
    await header(page);
    if (size.width === 390) {
      const boxes = await page.locator(".play-bar button:visible").evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return {
            name: node.getAttribute("aria-label"),
            y: Math.round(box.y + box.height / 2),
            right: box.right,
          };
        }),
      );
      const rows: number[] = [];
      for (const box of boxes) if (!rows.some((y) => Math.abs(y - box.y) <= 2)) rows.push(box.y);
      // The approved Update game storyboard adds a steady draft-status row.
      expect.soft(rows.length).toBeLessThanOrEqual(3);
      expect.soft(boxes.every((box) => box.right <= 390)).toBe(true);
      const settings = boxes.find((box) => box.name === "Settings")!;
      expect
        .soft(boxes.filter((box) => Math.abs(box.y - settings.y) <= 2).length)
        .toBeGreaterThan(1);
      await page.getByTestId("workspace-parts").click();
    }
    await shot(page, `parts-${size.width}`);
    await page.getByTestId("workspace-agent").click();
    const panel = page.getByTestId("workspace-agent-panel");
    await expect(panel).toBeVisible();
    for (let index = 0; index < 3; index++) {
      await page.getByTestId("agent-message").fill("Add a welcome sign");
      await panel.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByTestId("agent-review")).toBeVisible();
      await page.getByTestId("agent-reject").click();
      await expect(page.getByTestId("agent-review")).toBeHidden();
    }
    await panel.locator(".agent-panel__feed").evaluate((node) => {
      node.scrollTop = 0;
      node.dispatchEvent(new Event("scroll"));
    });
    await shot(page, `agent-reading-${size.width}`);
  });
}

for (const size of sizes) {
  test.describe(`${size.width} Create geometry`, () => {
    test.use({ hasTouch: size.width === 390 });
    test(`Create tools and Map heading fit ${size.width}${suites(size.width)}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await start(page);
      await shot(page, `tools-closed-${size.width}`);
      for (const control of await page.locator(".play-bar__actions button:visible").all())
        await inside(page, control);
      if (size.width === 390) await page.getByTestId("workspace-parts").click();
      await page.getByTestId("part-room:1:logic").click();
      await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
      await shot(page, `tools-editor-${size.width}`);
      for (const control of await page.locator(".play-bar__actions button:visible").all())
        await inside(page, control);
      await page.getByTestId("btn-world-map").click();
      const map = page.getByTestId("world-map");
      await expect(map).toBeVisible();
      const title = map.getByRole("heading", { name: "Map", exact: true });
      const status = map.getByTestId("map-paused");
      await expect(title).toBeVisible();
      await expect(status).toBeVisible();
      await expect(status).toHaveText("Game paused");
      await shot(page, `map-heading-${size.width}`);
      const headingBox = (await title.boundingBox())!;
      const statusBox = (await status.boundingBox())!;
      expect
        .soft(
          headingBox.x + headingBox.width <= statusBox.x ||
            statusBox.x + statusBox.width <= headingBox.x ||
            headingBox.y + headingBox.height <= statusBox.y ||
            statusBox.y + statusBox.height <= headingBox.y,
        )
        .toBe(true);
      await inside(page, status);
      await inside(page, map.getByTestId("map-close"));
      await map.getByTestId("map-close").click();
      await expect(map).toBeHidden();
    });
  });
}

for (const size of sizes) {
  test.describe(`${size.width} imported Map geometry`, () => {
    test.use({ hasTouch: size.width === 390 });
    test(`Imported Map heading fits ${size.width}${suites(size.width)}`, async ({ page }) => {
      await page.setViewportSize(size);
      await isolateStorage(page);
      await page.goto("/");
      const game = createContainer();
      game.putResource(
        "logic",
        0,
        assembleLogic("accept.input();return;", { dictionary: new Map() }).payload,
      );
      await cacheGame(page, {
        projectId: testProjectId("map-header"),
        title: "Map header",
        imported: true,
        provider: "stub",
        model: "stub",
        files: Object.fromEntries(game.files),
        words: [],
      });
      await page.reload();
      await page.getByTestId("btn-resume-cached").click();
      await expect(page.getByTestId("input-line")).toBeEnabled();
      await page.getByRole("radio", { name: "Create", exact: true }).click();
      await page.getByTestId("btn-world-map").click();
      const map = page.getByTestId("world-map");
      await expect(map).toBeVisible();
      await expect(map.getByTestId("btn-world-plan")).toBeVisible();
      await expect(map.getByTestId("btn-world-plan")).toHaveText("Full map");
      const title = map.getByRole("heading", { name: "Map", exact: true });
      const status = map.getByTestId("map-paused");
      await expect(title).toBeVisible();
      await expect(status).toBeVisible();
      await shot(page, `imported-map-${size.width}`);
      const titleBox = await title.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      });
      const statusBox = (await status.boundingBox())!;
      expect(
        titleBox.x + titleBox.width + 8 <= statusBox.x ||
          titleBox.y + titleBox.height <= statusBox.y,
      ).toBe(true);
    });
  });
}

test("A native refused write rejects the deferred update and rolls back its records @webkit-desktop", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await isolateStorage(page);
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { updateBodyRecords, readBodyRecordSet } =
      await import("/src/project/gameBodyStorage.ts");
    let errorName = "";
    try {
      await updateBodyRecords("native-refusal/head", () => ({
        reads: ["native-refusal/part"],
        complete: () => ({
          result: undefined,
          puts: [
            { projectId: "native-refusal/head", value: "queued first" },
            { projectId: "native-refusal/part", value: () => {} },
          ],
        }),
      }));
    } catch (error) {
      errorName = error instanceof DOMException ? error.name : String(error);
    }
    const records = await readBodyRecordSet(["native-refusal/head", "native-refusal/part"]);
    return { errorName, records: [...records.values()] };
  });
  expect(result).toEqual({ errorName: "DataCloneError", records: [undefined, undefined] });
  expect(pageErrors).toEqual([]);
});
