import type { Locator, Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { providerReply } from "../../test/provider-stream.ts";
import { expect, test } from "./test.ts";
import { configureAi, isolateStorage, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  runningWorkspaceDocument,
} from "./workspaceShared.ts";

// Caret, selection and viewport stay with their lines when another change lands in LOGIC or Notes.
type Gate = { next: string; started: PromiseWithResolvers<void>; go: PromiseWithResolvers<void> };
type Win = { __AGI_PROJECT__: { getSession(): ProjectSession } };
const has = expect.stringContaining;

async function setup(page: Page, width: number, height: number, key: string, content: string) {
  await page.setViewportSize({ width, height });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
  await workspaceSaved(page);
  await page.evaluate(
    async ([k, c]) => {
      const s = (window as unknown as Win).__AGI_PROJECT__.getSession();
      const proposal = s.model.propose(s.model.capture(), "Seed", [{ key: k!, content: c! }]);
      await s.submit({ proposal, label: "Seed", origin: "logic", author: "creator" });
      await s.flush();
    },
    [key, content],
  );
  await workspaceSaved(page);
  const queue: Gate[] = [];
  let pending: Gate | undefined;
  let seq = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    if (!pending) {
      pending = queue.shift()!;
      pending.started.resolve();
      await pending.go.promise;
      const args = JSON.stringify({
        label: `E${++seq}`,
        changes: [{ key, content: pending.next }],
      });
      const fn = {
        type: "function_call" as const,
        call_id: `f${seq}`,
        name: "propose_changes",
        arguments: args,
      };
      return route.fulfill(providerReply("openai", { id: `c${seq}`, output: [fn] }));
    }
    pending = undefined;
    return route.fulfill(providerReply("openai", { id: `d${++seq}`, output: [] }));
  });
  return async (next: string, whilePending: () => Promise<void>) => {
    const item = {
      next,
      started: Promise.withResolvers<void>(),
      go: Promise.withResolvers<void>(),
    };
    queue.push(item);
    const panel = page.getByTestId("workspace-agent-panel");
    if (!(await panel.isVisible())) await page.getByTestId("workspace-agent").click();
    await page.getByTestId("agent-message").fill("Edit");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await item.started.promise;
    if (width <= 600) await panel.getByTestId("agent-panel-close").click();
    await whilePending();
    item.go.resolve();
    await expect.poll(() => runningWorkspaceDocument(page, key)).toBe(next);
  };
}

const monacoEval = <T>(page: Page, body: string, arg?: unknown) =>
  page.evaluate(
    async ([src, a]) => {
      const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
      const ed = monaco.editor.getEditors().find((e) => e.getDomNode()?.getClientRects().length)!;
      return new Function("ed", "m", "a", src)(ed, ed.getModel()!, a) as T;
    },
    [body, arg] as const,
  );
const selectLogic = (page: Page, line: number, word: string) =>
  monacoEval<void>(
    page,
    "const c=m.getLineContent(a[0]).indexOf(a[1])+1;ed.setSelection({startLineNumber:a[0],startColumn:c,endLineNumber:a[0],endColumn:c+a[1].length});ed.focus();",
    [line, word],
  );
const selectNote = (notes: Locator, word: string, end = false) =>
  notes.evaluate(
    (el: HTMLTextAreaElement, [w, e]) => {
      const i = w ? el.value.indexOf(w) : 0;
      el.focus();
      el.setSelectionRange(e ? i + w.length : i, i + w.length);
    },
    [word, end] as const,
  );
const logicRead =
  "const p=ed.getPosition(),t=ed.getVisibleRanges()[0]?.startLineNumber??1;return{line:p.lineNumber,text:m.getLineContent(p.lineNumber),sel:m.getValueInRange(ed.getSelection()),top:m.getLineContent(t),focused:ed.hasTextFocus(),inView:ed.getVisibleRanges().some(r=>r.startLineNumber<=p.lineNumber&&p.lineNumber<=r.endLineNumber)};";
const noteRead = (el: HTMLTextAreaElement) => ({
  v: el.value,
  sel: el.value.slice(el.selectionStart, el.selectionEnd),
  line: el.value.slice(0, el.selectionStart).split("\n").at(-1)!,
  after: el.value.slice(el.selectionStart, el.selectionStart + 8),
  focused: document.activeElement === el,
});

test("LOGIC keeps caret, selection, focus and viewport @webkit-desktop", async ({ page }) => {
  const base = `if (new_room) { load.pic(v0); draw.pic(v0); show.pic(); }\n${Array.from({ length: 100 }, (_, i) => `assignn(v100, ${(i + 1) % 200}); // r${i + 1}`).join("\n")}\nreturn;\n`;
  const apply = await setup(page, 1280, 720, "logic:1", base);
  await openWorkspaceLogic(page, 1);
  const check = (want: Record<string, unknown>) =>
    expect.poll(() => monacoEval<Record<string, unknown>>(page, logicRead)).toMatchObject(want);
  const added = Array.from({ length: 15 }, (_, i) => `// added ${i + 1}`).join("\n");
  // Lines added above while typing (default autoApply ON), removed above with selection, added below.
  await apply(base.replace("}\n", `}\n${added}\n`), async () => {
    await focusWorkspaceLogic(page);
    await monacoEval(
      page,
      "ed.setPosition({lineNumber:80,column:m.getLineMaxColumn(80)});ed.revealLineInCenter(80);ed.focus();",
    );
    await page.keyboard.insertText(" p1_");
  });
  await check({ line: 95, focused: true, inView: true });
  await page.keyboard.insertText("p2");
  await check({ text: has("p1_p2") });
  await apply(base, () => selectLogic(page, 95, "p2"));
  await check({ line: 80, sel: "p2", focused: true, inView: true });
  await apply(base.replace("return;", "// below\nreturn;"), () => focusWorkspaceLogic(page));
  await check({ line: 80, sel: "p2" });
  // Caret's own line changed, then removed, then off-screen viewport pinned.
  await workspaceUpdated(page);
  const own = (await runningWorkspaceDocument(page, "logic:1")).replace("79);", "179);");
  await apply(own, () => selectLogic(page, 80, "p1_p2"));
  await check({ line: 80, sel: "p1_p2" });
  const removed = own.replace(" p1_p2", "");
  await apply(removed, () => focusWorkspaceLogic(page));
  await check({ line: 80, sel: "" });
  let top = "";
  await apply(removed.replace("}\n", `}\n${added}\n`), async () => {
    top = await monacoEval<string>(
      page,
      "ed.setPosition({lineNumber:1,column:1});ed.setScrollTop(ed.getTopForLineNumber(70));return m.getLineContent(ed.getVisibleRanges()[0].startLineNumber);",
    );
  });
  await check({ line: 1, top });
});

for (const [w, h, tag] of [
  [1280, 720, "@webkit-desktop"],
  [390, 844, "@phone"],
] as const) {
  test(`Notes keeps caret, selection and focus ${w} ${tag}`, async ({ page }) => {
    const base = Array.from({ length: 60 }, (_, i) => `Note ${i + 1}: steady`).join("\n") + "\n";
    const apply = await setup(page, w, h, "notes", base);
    await page.getByTestId("part-notes").click();
    const notes = page.getByRole("textbox", { name: "Game notes", exact: true });
    await expect(notes).toBeVisible();
    const check = (want: Record<string, unknown>) =>
      expect.poll(() => notes.evaluate(noteRead)).toMatchObject(want);
    const added = Array.from({ length: 15 }, (_, i) => `Header ${i + 1}`).join("\n");
    // Lines added above while typing, removed above with selection, and added below.
    await apply(`${added}\n${base}`, async () => {
      await selectNote(notes, "Note 40: steady", true);
      await page.keyboard.insertText(" p1_");
    });
    await check({ v: has("Header 15"), focused: true, line: "Note 40: steady p1_" });
    await page.keyboard.insertText("p2");
    await check({ v: has("p1_p2") });
    await apply(base, () => selectNote(notes, "p2"));
    await check({ sel: "p2", focused: true });
    await apply(`${base}End\n`, () => selectNote(notes, "p2"));
    await check({ v: has("End\n"), sel: "p2" });
    // Caret at start of line 1 with line above, own line edited & removed, and unfocused stays blurred.
    await workspaceUpdated(page);
    if (w <= 600) await page.getByRole("button", { name: "Edit", exact: true }).click();
    const withTop = `Top\n${await runningWorkspaceDocument(page, "notes")}`;
    await apply(withTop, () => selectNote(notes, "", true));
    await check({ v: has("Top\n"), after: "Note 1: ", focused: true });
    const own = withTop.replace("Note 40: steady", "Note 40: always steady");
    await apply(own, () => selectNote(notes, "p1_p2"));
    await check({ v: has("always steady"), sel: "p1_p2", focused: true });
    const removed = own.replace(" p1_p2", "");
    await apply(removed, () => selectNote(notes, "p1_p2"));
    await check({ sel: "", line: "Note 40: always steady" });
    await apply(`${added}\n${removed}`, () =>
      notes.evaluate((el: HTMLTextAreaElement) => el.blur()),
    );
    await check({ v: has("Header 15"), focused: false });
  });
}
