import type { Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import {
  editFromCard,
  enterCreateMode,
  isolateStorage,
  savedGameCard,
  workspaceSaved,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import { openStoredWorkspace, openWorkspaceLogic } from "./workspaceShared.ts";

/** The engine-side workspace codec, served by Vite's /@fs escape for seeding. */
const WORKSPACE_MODULE =
  "/@fs" + fileURLToPath(new URL("../../src/authoring/projectWorkspace.ts", import.meta.url));

test.use({ viewport: { width: 1440, height: 900 } });

/** Seed a saved project through the same storage path "Create game" uses. */
async function seedProject(
  page: Page,
  title: string,
  kind: "blank" | "starter" = "starter",
): Promise<string> {
  const projectId = await page.evaluate(
    async ({ title, kind }) => {
      const { prepareLocalProject } = await import("/src/project/localProject.ts");
      const prepared = prepareLocalProject({ title, kind });
      await prepared.save();
      return prepared.projectId as string;
    },
    { title, kind },
  );
  return projectId;
}

/**
 * Seed a blank project whose LOGIC 0 has no source claim: retained native
 * bytes beside authored text, the smallest project that exercises the
 * first-open fallback.
 */
async function seedMixedProject(page: Page, title: string): Promise<string> {
  const projectId = await page.evaluate(
    async ({ name, workspaceModule }) => {
      const { prepareLocalProject } = await import("/src/project/localProject.ts");
      const prepared = prepareLocalProject({ title: name, kind: "starter" });
      await prepared.save();
      const storage = await import("/src/project/gameStorage.ts");
      const { readProjectWorkspace, writeProjectWorkspace } = await import(workspaceModule);
      const data = await storage.loadAuthoredGame(prepared.projectId);
      if (!data) throw new Error("seeded project did not persist");
      const documents = { ...readProjectWorkspace(data.workspace) };
      delete documents["logic:0"];
      data.workspace = writeProjectWorkspace(documents);
      await storage.saveAuthoredGame(prepared.projectId, data);
      return prepared.projectId as string;
    },
    { name: title, workspaceModule: WORKSPACE_MODULE },
  );
  return projectId;
}

/** The library card's Edit verb opens LOGIC editor on the stored project. */
async function openStudio(page: Page, title: string): Promise<void> {
  await openStoredWorkspace(page, title);
  await openWorkspaceLogic(page);
}

test("a fresh Starter opens on its room's real source, not the LOGIC 0 boilerplate", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await seedProject(page, "First impression", "starter");
  await page.reload();
  await openStudio(page, "First impression");

  // LOGIC 1's authored room code is the first document, not the boot/menu
  // boilerplate — the tab and the editor agree.
  await expect(page.getByTestId("project-tab-logic:1")).toHaveAttribute("aria-selected", "true");
  const viewLines = page
    .getByTestId("workspace-logic-editor")
    .filter({ visible: true })
    .locator(".view-lines");
  await expect(viewLines).toBeVisible();
  await expect(viewLines).toContainText("draw the clearing and place the hero");
  await expect(viewLines).not.toContainText("set.menu(");
  await reviewShot(page, "first-impression-room-source");
});

test("Edit on Home returns to the parts that were open, and opens LOGIC 1 when none is left", async ({
  page,
}) => {
  const tab = (key: string) => page.getByTestId(`project-tab-${key}`);
  const edit = async () => {
    await page.getByTestId("btn-exit").click();
    await editFromCard(page, savedGameCard(page, "Where I was"));
    await expect(page.getByTestId("workspace-editor")).toBeVisible();
  };
  const openTabs = () =>
    page
      .locator('[data-testid^="project-tab-"][role="tab"]')
      .evaluateAll((tabs) => tabs.map((each) => each.getAttribute("data-testid")!.slice(12)));
  await isolateStorage(page);
  await page.goto("/");
  await seedProject(page, "Where I was");
  await page.reload();
  await openStudio(page, "Where I was");
  for (const part of ["part-view:0", "part-room:1:picture:1", "part-notes"])
    await page.getByTestId(part).click();
  await tab("picture:1").click();
  await workspaceSaved(page);
  const parts = ["logic:1", "view:0", "picture:1", "notes"];

  // The page the parts were opened in, and a fresh one, which has only what is kept for later.
  await edit();
  expect(await openTabs()).toEqual(parts);
  await expect(tab("picture:1")).toHaveAttribute("aria-selected", "true");
  await page.evaluate(() => sessionStorage.clear());
  await page.goto("/");
  await editFromCard(page, savedGameCard(page, "Where I was"));
  await expect(tab("picture:1")).toHaveAttribute("aria-selected", "true");
  expect(await openTabs()).toEqual(parts);
  await enterCreateMode(page);

  // The one part that was open has left the game since.
  await page.getByTestId("btn-exit").click();
  await page.evaluate(() => {
    const gone = JSON.stringify({ tabs: ["view:99"], selected: "view:99" });
    for (const store of [localStorage, sessionStorage])
      for (const key of Object.keys(localStorage))
        if (key.startsWith("monotio_agi.workspaceTabs.")) store.setItem(key, gone);
  });
  await editFromCard(page, savedGameCard(page, "Where I was"));
  await expect(tab("logic:1")).toHaveAttribute("aria-selected", "true");
});

test("a project with retained LOGIC bytes keeps the plain first document", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await seedMixedProject(page, "Mixed bytes");
  await page.reload();
  await openStudio(page, "Mixed bytes");

  await openWorkspaceLogic(page, 0);
  await expect(page.getByTestId("project-tab-logic:0")).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByTestId("workspace-logic-editor").filter({ visible: true }).locator(".view-lines"),
  ).toContainText("#message");
});
