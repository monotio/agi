import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import { isolateStorage, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

// Undo pressed while an Update is still saving belongs to that Update: it waits for the save
// and then undoes it. The note about an earlier Update stays away until this one has finished.

type Probe = {
  __AGI_PROJECT__: { getSession(): ProjectSession };
  saving?: boolean;
  finishSave?: () => void;
};

async function addLine(page: Page, line: string): Promise<void> {
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type(`\n${line}`);
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain(line);
  await workspaceSaved(page);
}

const gameLogic = (page: Page) =>
  page.evaluate(() =>
    String(
      (window as unknown as Probe).__AGI_PROJECT__.getSession().model.capture().read("logic:1")
        ?.content,
    ),
  );

for (const press of ["the shortcut", "the toolbar button"] as const)
  test(`Undo pressed with ${press} while an Update is still saving undoes that Update`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
    await workspaceSaved(page);
    await openWorkspaceLogic(page);

    await addLine(page, "// first");
    await workspaceUpdated(page);
    const updated = page.getByTestId("workspace-updated");
    await expect(updated).toBeVisible();
    const first = await gameLogic(page);
    expect(first).toContain("// first");

    await addLine(page, "// second");
    // Hold the save that ends the next Update, once the game holds the new line.
    await page.evaluate(() => {
      const probe = window as unknown as Probe;
      const session = probe.__AGI_PROJECT__.getSession();
      const flush = session.flush.bind(session);
      const held = new Promise<void>((finish) => {
        probe.finishSave = finish;
      });
      session.flush = async () => {
        if (String(session.model.capture().read("logic:1")?.content).includes("// second")) {
          probe.saving = true;
          await held;
        }
        await flush();
      };
    });
    await page.getByTestId("workspace-update").click();
    await page.waitForFunction(() => (window as unknown as Probe).saving === true);
    await expect(page.getByTestId("workspace-pending")).toBeHidden();
    await expect(updated).toBeHidden();

    if (press === "the shortcut") {
      await focusWorkspaceLogic(page);
      await page.keyboard.press("ControlOrMeta+z");
    } else {
      // The button can be pressed, because the press waits for the Update. Redo has nothing to do.
      await expect(page.getByTestId("workspace-redo")).toBeDisabled();
      await page.getByTestId("workspace-undo").click();
    }
    expect(await gameLogic(page)).toContain("// second");
    await page.evaluate(() => (window as unknown as Probe).finishSave!());

    await expect.poll(() => gameLogic(page)).toBe(first);
    await workspaceSaved(page);
    await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(first);
    await expect(page.getByTestId("workspace-redo")).toBeEnabled();
    await expect(page.getByTestId("workspace-pending")).toBeHidden();
  });
