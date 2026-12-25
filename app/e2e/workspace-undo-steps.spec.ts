import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { isolateStorage, waitForRoom } from "./engineProbe.ts";
import { expect, test } from "./test.ts";
import { openWorkspaceLogic, workspaceDocument } from "./workspaceShared.ts";

/** Keys at the end of one line, or a paste there, without the gaps of a busy computer. */
async function write(page: Page, lineNumber: number, text: string, how: "type" | "paste") {
  await page.evaluate(
    async ({ lineNumber, text, how }) => {
      const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
      const editor = monaco.editor
        .getEditors()
        .find((editor) => editor.getDomNode()?.offsetParent)!;
      editor.focus();
      editor.setPosition({ lineNumber, column: 1_000 });
      for (const part of how === "type" ? text : [text])
        editor.trigger("keyboard", how, { text: part });
    },
    { lineNumber, text, how },
  );
}

/** The LOGIC on the screen, its caret, the lines in view and whether keys reach it. */
async function shown(page: Page) {
  return page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const editor = monaco.editor.getEditors().find((editor) => editor.getDomNode()?.offsetParent);
    if (!editor) return undefined;
    const line = editor.getPosition()!.lineNumber;
    return {
      part: editor.getModel()!.uri.path.slice(1),
      line,
      inView: editor
        .getVisibleRanges()
        .some((range) => range.startLineNumber <= line && line <= range.endLineNumber),
      typing: editor.hasTextFocus(),
    };
  });
}

async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const editor = monaco.editor.getEditors().find((editor) => editor.getDomNode()?.offsetParent)!;
    editor.setPosition({ lineNumber: 1, column: 1 });
    editor.setScrollTop(0);
  });
}

for (const size of [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
]) {
  test.describe(`${size.width}×${size.height}${size.tag}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test.beforeEach(async ({ page }) => {
      await isolateStorage(page);
      await page.goto("/#create-adventure");
      await page.getByTestId("local-create-kind-starter").click();
      await page.getByRole("button", { name: "Start building", exact: true }).click();
      await waitForRoom(page, 1);
    });

    test("each Undo takes back one change and shows the part it belongs to", async ({ page }) => {
      await openWorkspaceLogic(page, 0);
      const boot = await workspaceDocument(page, "logic:0");
      const last = boot.trimEnd().split("\n").length;
      await write(page, last, " // boot", "type");
      await scrollToTop(page);

      await openWorkspaceLogic(page, 1);
      const steps = [await workspaceDocument(page, "logic:1")];
      const changes = [
        [30, " // first", "type"],
        [2, " // second", "type"],
        [2, " and pasted words", "paste"],
        [2, "!", "type"],
      ] as const;
      for (const [line, text, how] of changes) {
        await write(page, line, text, how);
        steps.push(await workspaceDocument(page, "logic:1"));
      }
      await scrollToTop(page);

      // With the keyboard: the caret follows the change and the next key goes there.
      for (const [index, [line]] of [...changes.entries()].reverse()) {
        await page.keyboard.press("ControlOrMeta+z");
        await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(steps[index]);
        await expect
          .poll(() => shown(page))
          .toEqual({ part: "logic:1", line, inView: true, typing: true });
      }
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => workspaceDocument(page, "logic:0")).toBe(boot);
      await expect
        .poll(() => shown(page))
        .toEqual({ part: "logic:0", line: last, inView: true, typing: true });
      await page.screenshot({
        path: test.info().outputPath(`undo-opened-logic-0-${size.width}.png`),
        animations: "disabled",
      });

      // With the button: the same, and the keyboard of a phone stays away.
      await scrollToTop(page);
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
      const redo = page.getByTestId("workspace-redo");
      await redo.click();
      await expect
        .poll(() => shown(page))
        .toEqual({ part: "logic:0", line: last, inView: true, typing: false });
      await redo.click();
      await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(steps[1]);
      await expect
        .poll(() => shown(page))
        .toEqual({ part: "logic:1", line: 30, inView: true, typing: false });
      for (const step of steps.slice(2)) {
        await redo.click();
        await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(step);
      }
    });

    test("Undo shows the changed line of a long note, and stays when its part is gone", async ({
      page,
    }) => {
      const lines = Array.from({ length: 80 }, (_, line) => `Line ${line + 1}`);
      await openWorkspaceLogic(page, 1);
      await page.evaluate(async (lines) => {
        const drafts = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__
          .getSession()
          .drafts();
        drafts.stageTransaction([{ key: "notes", content: lines.join("\n") }]);
        const changed = lines.with(59, "Line 60 is new");
        drafts.stageTransaction([{ key: "notes", content: changed.join("\n") }]);
        drafts.stageTransaction([{ key: "picture:9", content: "end\n" }]);
      }, lines);

      const undo = page.getByTestId("workspace-undo");
      await undo.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            (
              window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
            ).__AGI_PROJECT__
              .getSession()
              .workingSnapshot()
              .keys.includes("picture:9"),
          ),
        )
        .toBe(false);
      expect((await shown(page))?.part).toBe("logic:1");

      await undo.click();
      const notes = page.getByRole("textbox", { name: "Game notes" });
      await expect(notes).toBeVisible();
      await expect(notes).not.toBeFocused();
      const place = () =>
        notes.evaluate((area: HTMLTextAreaElement) => {
          const height = Number.parseFloat(getComputedStyle(area).lineHeight);
          const top = 59 * height + Number.parseFloat(getComputedStyle(area).paddingTop);
          return {
            line: area.value.split("\n")[59],
            inView: top >= area.scrollTop && top + height <= area.scrollTop + area.clientHeight,
          };
        });
      await expect.poll(place).toEqual({ line: "Line 60", inView: true });
      await page.screenshot({
        path: test.info().outputPath(`undo-opened-notes-${size.width}.png`),
        animations: "disabled",
      });
      await page.getByTestId("workspace-redo").click();
      await expect.poll(place).toEqual({ line: "Line 60 is new", inView: true });
    });
  });
}
