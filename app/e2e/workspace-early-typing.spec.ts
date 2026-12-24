import type { Page } from "@playwright/test";
import { test, expect } from "./test.ts";
import { DEADLINES } from "./deadlines.ts";
import { isolateStorage, workspaceSaved } from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

// Unsaved edits of an earlier visit are read after the project itself. On a slow or busy disk
// a person can reach the editor first, and what is typed then must not take their place.

type Held = { heldEdits?: boolean; releaseEdits?: () => void };

/** Hold the first read of the unsaved edits until the page is told to go on. */
async function holdUnsavedEdits(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const probe = window as unknown as Held;
    let released = false;
    probe.releaseEdits = () => (released = true);
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey) {
      const request = get.call(this, key);
      if (released || typeof key !== "string" || !/^part-drafts\/[^/]+$/.test(key)) return request;
      probe.heldEdits = true;
      const read = get.bind(this);
      let done: IDBRequest["onsuccess"] = null;
      Object.defineProperty(request, "onsuccess", {
        get: () => done,
        set: (run: typeof done) => (done = run),
      });
      // Reading on keeps the transaction open until the edits may arrive.
      const wait = (event: Event) => {
        if (released) done?.call(request, event);
        else read("part-drafts").addEventListener("success", wait);
      };
      request.addEventListener("success", wait);
      return request;
    };
  });
}

test("typing before the unsaved edits of an earlier visit have loaded keeps those edits", async ({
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
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type("\n// from yesterday");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// from yesterday");
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();

  await holdUnsavedEdits(page);
  await page.reload();
  const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await expect(editor.locator('.monaco-editor[role="code"]')).toBeVisible({
    timeout: DEADLINES.editor,
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as Held).heldEdits)).toBe(true);
  // The person types at once, whatever the editor allows by then.
  await editor.locator('.monaco-editor[role="code"]').click();
  await page.keyboard.type("// from today\n");
  await page.evaluate(() => (window as unknown as Held).releaseEdits!());

  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// from yesterday");
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  // Once the edits are here, typing goes on as usual.
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await expect(editor).toContainText("from yesterday");
  await page.keyboard.type("\n// afterwards");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// afterwards");
  expect(await workspaceDocument(page, "logic:1")).toContain("// from yesterday");
});
