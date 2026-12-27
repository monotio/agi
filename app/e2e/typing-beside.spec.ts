import type { Page } from "@playwright/test";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { providerReply } from "../../test/provider-stream.ts";
import { expect, test } from "./test.ts";
import { configureAi, isolateStorage, workspaceSaved, workspaceUpdated } from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  runningWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";

// The rule: when another change lands in the same LOGIC or Notes while the creator edits,
// the cursor, selection and visible text stay in place without disturbing focus, phone keyboard
// or an active IME composition.

async function starter(page: Page, name: string, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(name);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
  await workspaceSaved(page);
}

async function seedDocuments(
  page: Page,
  changes: readonly { key: string; content: string }[],
): Promise<void> {
  await page.evaluate(async (changes) => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const session = probe.__AGI_PROJECT__.getSession();
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Seed", changes),
      label: "Seed",
      origin: "logic",
      author: "creator",
    });
    await session.flush();
  }, changes);
  await workspaceSaved(page);
}

/** Queue one stubbed OpenAI Agent turn that applies `changes` automatically on release. */
function makeAgentQueue(page: Page) {
  const queue: {
    key: string;
    content: string;
    started: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  }[] = [];
  let pending: (typeof queue)[number] | undefined;
  let seq = 0;
  const ready = page.route("**/api/openai/v1/responses", async (route) => {
    if (!pending) {
      pending = queue.shift();
      if (!pending) throw new Error("Unexpected Agent request");
      pending.started.resolve();
      await pending.release.promise;
      const id = ++seq;
      await route.fulfill(
        providerReply("openai", {
          id: `call-${id}`,
          output: [
            {
              type: "function_call",
              call_id: `fc-${id}`,
              name: "propose_changes",
              arguments: JSON.stringify({
                label: `Edit ${id}`,
                changes: [{ key: pending.key, content: pending.content }],
              }),
            },
          ],
        }),
      );
      return;
    }
    const id = ++seq;
    pending = undefined;
    await route.fulfill(
      providerReply("openai", {
        id: `done-${id}`,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `Done ${id}.` }],
          },
        ],
      }),
    );
  });

  async function start(key: string, content: string, prompt: string) {
    await ready;
    const item = {
      key,
      content,
      started: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    queue.push(item);
    const panel = page.getByTestId("workspace-agent-panel");
    if (!(await panel.isVisible())) await page.getByTestId("workspace-agent").click();
    await expect(panel).toBeVisible();
    await page.getByTestId("agent-message").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await item.started.promise;
    if (page.viewportSize()!.width <= 600) {
      await panel.getByTestId("agent-panel-close").click();
      await expect(panel).toBeHidden();
    }
    return item.release.resolve;
  }

  return { start };
}

test("LOGIC keeps cursor, selection, screen height, focus and IME when another change lands @webkit-desktop", async ({
  page,
}) => {
  await starter(page, "Typing beside LOGIC", 1280, 720);
  await openWorkspaceLogic(page, 1);

  const baseLines = [
    "if (new_room) {",
    "  load.pic(v0);",
    "  draw.pic(v0);",
    "  show.pic();",
    "}",
    ...Array.from({ length: 110 }, (_, i) => `assignn(v100, ${(i + 1) % 200}); // row ${i + 1}`),
    "return;",
    "",
  ];
  const baseLogic = baseLines.join("\n");
  await seedDocuments(page, [{ key: "logic:1", content: baseLogic }]);

  // Leave "Apply changes automatically" at its default (on) and open the Agent.
  const agent = makeAgentQueue(page);
  await page.getByTestId("workspace-agent").click();
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();

  const logicState = () =>
    page.evaluate(async () => {
      const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
      const ed = monaco.editor
        .getEditors()
        .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
      const model = ed.getModel()!;
      const pos = ed.getPosition()!;
      const sel = ed.getSelection()!;
      const at = ed.getScrolledVisiblePosition(pos);
      const topLine = ed.getVisibleRanges()[0]?.startLineNumber ?? 1;
      return {
        line: pos.lineNumber,
        column: pos.column,
        lineText: model.getLineContent(pos.lineNumber),
        selected: model.getValueInRange(sel),
        screenY: at?.top ?? null,
        scrollTop: ed.getScrollTop(),
        topLine,
        topLineText: model.getLineContent(topLine),
        topLineY: ed.getTopForLineNumber(topLine) - ed.getScrollTop(),
        hasFocus: ed.hasTextFocus(),
      };
    });

  // 1. Lines added above while typing: cursor, focus and screen height stay with the line.
  const inserted = Array.from({ length: 15 }, (_, i) => `// added ${i + 1}`).join("\n");
  const withAdded = baseLogic.replace("}\n", `}\n${inserted}\n`);
  const releaseAdd = await agent.start("logic:1", withAdded, "Add 15 lines at top");

  await focusWorkspaceLogic(page);
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    const line = 80;
    ed.setPosition({ lineNumber: line, column: ed.getModel()!.getLineMaxColumn(line) });
    ed.revealLineInCenter(line);
    ed.focus();
  });
  await page.keyboard.insertText(" part1_");
  const beforeAdd = await logicState();
  expect(beforeAdd.line).toBe(80);
  expect(beforeAdd.lineText).toContain("part1_");

  releaseAdd();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toContain("// added 15");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// added 15");
  await expect.poll(async () => (await logicState()).line).toBe(95);

  const afterAdd = await logicState();
  expect(afterAdd.hasFocus).toBe(true);
  expect(afterAdd.lineText).toContain("part1_");
  expect(Math.abs(afterAdd.screenY! - beforeAdd.screenY!)).toBeLessThanOrEqual(2);
  await page.keyboard.insertText("part2");
  await expect.poll(async () => (await logicState()).lineText).toContain("part1_part2");

  // 2. Lines removed above while a selection is active: selection stays on its text and height.
  const releaseRemove = await agent.start("logic:1", baseLogic, "Remove added lines");
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    const text = ed.getModel()!.getLineContent(95);
    const start = text.indexOf("part2") + 1;
    ed.setSelection({
      startLineNumber: 95,
      startColumn: start,
      endLineNumber: 95,
      endColumn: start + "part2".length,
    });
    ed.focus();
  });
  const beforeRemove = await logicState();
  expect(beforeRemove.selected).toBe("part2");

  releaseRemove();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).not.toContain("// added 15");
  await expect.poll(async () => (await logicState()).line).toBe(80);
  const afterRemove = await logicState();
  expect(afterRemove.selected).toBe("part2");
  expect(afterRemove.hasFocus).toBe(true);
  expect(Math.abs(afterRemove.screenY! - beforeRemove.screenY!)).toBeLessThanOrEqual(2);

  // 3. Lines changed below: cursor and scroll stay put.
  const withBelow = baseLogic.replace("return;\n", "// below 1\n// below 2\nreturn;\n");
  const releaseBelow = await agent.start("logic:1", withBelow, "Add lines at bottom");
  await focusWorkspaceLogic(page);
  const beforeBelow = await logicState();
  releaseBelow();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toContain("// below 2");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// below 2");
  const afterBelow = await logicState();
  expect(afterBelow.line).toBe(beforeBelow.line);
  expect(afterBelow.column).toBe(beforeBelow.column);
  expect(afterBelow.scrollTop).toBe(beforeBelow.scrollTop);

  // 4. Cursor's own line changed: cursor stays with unchanged text, and stands where removed text was.
  await workspaceUpdated(page);
  const current = await runningWorkspaceDocument(page, "logic:1");
  const ownLineChanged = current.replace(
    "assignn(v100, 75); // row 75",
    "assignn(v100, 175); // row 75",
  );
  const releaseOwn = await agent.start("logic:1", ownLineChanged, "Change number on line 80");
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    const text = ed.getModel()!.getLineContent(80);
    const col = text.indexOf("part1_part2") + 1;
    ed.setSelection({
      startLineNumber: 80,
      startColumn: col,
      endLineNumber: 80,
      endColumn: col + "part1_part2".length,
    });
    ed.focus();
  });
  const beforeOwn = await logicState();
  releaseOwn();
  await expect
    .poll(() => runningWorkspaceDocument(page, "logic:1"))
    .toContain("assignn(v100, 175);");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("assignn(v100, 175);");
  const afterOwn = await logicState();
  expect(afterOwn.line).toBe(80);
  expect(afterOwn.selected).toBe("part1_part2");
  expect(Math.abs(afterOwn.screenY! - beforeOwn.screenY!)).toBeLessThanOrEqual(2);

  // When the selected text itself is removed, cursor stands where it was.
  const removedOwn = ownLineChanged.replace(" part1_part2", "");
  const releaseDelOwn = await agent.start("logic:1", removedOwn, "Remove suffix on line 80");
  const beforeDelCol = (await logicState()).column;
  releaseDelOwn();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).not.toContain("part1_part2");
  await expect.poll(() => workspaceDocument(page, "logic:1")).not.toContain("part1_part2");
  const afterDelOwn = await logicState();
  expect(afterDelOwn.line).toBe(80);
  expect(afterDelOwn.selected).toBe("");
  expect(afterDelOwn.column).toBeLessThanOrEqual(beforeDelCol);

  // 5. Cursor off-screen: visible lines stay at the same height on screen.
  const offscreenAdded = removedOwn.replace("}\n", `}\n${inserted}\n`);
  const releaseOff = await agent.start(
    "logic:1",
    offscreenAdded,
    "Add lines while cursor offscreen",
  );
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    ed.setPosition({ lineNumber: 2, column: 1 });
    ed.setScrollTop(ed.getTopForLineNumber(70));
  });
  const beforeOff = await logicState();
  expect(beforeOff.line).toBe(2);
  releaseOff();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toContain("// added 15");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// added 15");
  const afterOff = await logicState();
  expect(afterOff.line).toBe(2);
  expect(afterOff.topLineText).toBe(beforeOff.topLineText);
  expect(Math.abs(afterOff.topLineY - beforeOff.topLineY)).toBeLessThanOrEqual(2);

  // 6. Active IME composition in LOGIC is not disturbed when lines above are removed.
  const releaseIme = await agent.start("logic:1", removedOwn, "Remove lines during IME");
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    const line = 95;
    ed.setPosition({ lineNumber: line, column: ed.getModel()!.getLineMaxColumn(line) });
    ed.revealLineInCenter(line);
    ed.focus();
    const area = ed.getDomNode()!.querySelector("textarea")!;
    area.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    area.value = " // nihon";
    area.setSelectionRange(area.value.length, area.value.length);
    area.dispatchEvent(new CompositionEvent("compositionupdate", { data: " // nihon" }));
  });
  await expect.poll(async () => (await logicState()).lineText).toContain("// nihon");
  releaseIme();
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).not.toContain("// added 15");
  await expect.poll(() => workspaceDocument(page, "logic:1")).not.toContain("// added 15");
  await expect.poll(async () => (await logicState()).line).toBe(80);
  await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const ed = monaco.editor
      .getEditors()
      .find((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0)!;
    const area = ed.getDomNode()!.querySelector("textarea")!;
    area.dispatchEvent(new CompositionEvent("compositionend", { data: " // 日本" }));
  });
  await expect.poll(async () => (await logicState()).lineText).toContain("// 日本");
  expect((await logicState()).lineText).not.toContain("// nihon");
});

for (const size of [
  { width: 1280, height: 720, tag: "@webkit-desktop" },
  { width: 390, height: 844, tag: "@phone" },
]) {
  test(`Notes keeps cursor, selection, screen height, focus and IME when another change lands ${size.width} ${size.tag}`, async ({
    page,
  }) => {
    await starter(page, `Typing beside Notes ${size.width}`, size.width, size.height);
    const baseNotes =
      Array.from(
        { length: 80 },
        (_, i) => `Note line ${i + 1}: keep the story tone steady and warm across every room`,
      ).join("\n") + "\n";
    await seedDocuments(page, [{ key: "notes", content: baseNotes }]);

    await page.getByTestId("part-notes").click();
    const notes = page.getByRole("textbox", { name: "Game notes", exact: true });
    await expect(notes).toBeVisible();

    const agent = makeAgentQueue(page);

    const noteState = () =>
      notes.evaluate((el: HTMLTextAreaElement) => {
        const { value, selectionStart, selectionEnd, scrollTop, clientHeight } = el;
        const style = getComputedStyle(el);
        const pad = Number.parseFloat(style.paddingBottom) || 0;
        el.style.height = "0";
        const head = value.slice(0, selectionStart);
        el.value = !head || head.endsWith("\n") ? `${head}\u200b` : head;
        const cursorY = el.scrollHeight - pad - scrollTop;
        el.value = value;
        el.style.height = "";
        el.scrollTop = scrollTop;
        if (document.activeElement === el) el.setSelectionRange(selectionStart, selectionEnd);
        return {
          selectionStart,
          selectionEnd,
          selected: value.slice(selectionStart, selectionEnd),
          beforeCursor: value.slice(Math.max(0, selectionStart - 20), selectionStart),
          cursorY,
          scrollTop,
          clientHeight,
          hasFocus: document.activeElement === el,
        };
      });

    // 1. Lines added above while typing: cursor, focus and visual height stay with the line.
    const inserted = Array.from({ length: 15 }, (_, i) => `Agent header note ${i + 1}`).join("\n");
    const withAdded = `${inserted}\n${baseNotes}`;
    const releaseAdd = await agent.start("notes", withAdded, "Add 15 note headers");

    await notes.evaluate((el: HTMLTextAreaElement) => {
      const text = el.value;
      const target =
        text.indexOf("Note line 50:") +
        "Note line 50: keep the story tone steady and warm across every room".length;
      el.style.height = "0";
      el.value = text.slice(0, target);
      const y = el.scrollHeight;
      el.value = text;
      el.style.height = "";
      el.scrollTop = Math.max(0, y - el.clientHeight / 2);
      el.focus({ preventScroll: true });
      el.setSelectionRange(target, target);
    });
    await page.keyboard.insertText(" part1_");
    const beforeAdd = await noteState();
    expect(beforeAdd.beforeCursor).toContain("part1_");
    expect(beforeAdd.hasFocus).toBe(true);

    releaseAdd();
    await expect
      .poll(() => runningWorkspaceDocument(page, "notes"))
      .toContain("Agent header note 15");
    await expect.poll(() => workspaceDocument(page, "notes")).toContain("Agent header note 15");
    await expect.poll(() => notes.inputValue()).toContain("Agent header note 15");

    const afterAdd = await noteState();
    expect(afterAdd.hasFocus).toBe(true);
    expect(afterAdd.beforeCursor).toContain("part1_");
    expect(Math.abs(afterAdd.cursorY - beforeAdd.cursorY)).toBeLessThanOrEqual(2);
    await page.keyboard.insertText("part2");
    await expect.poll(() => notes.inputValue()).toContain("part1_part2");

    // 2. Lines removed above while selection is active: selection stays on its text and height.
    const releaseRemove = await agent.start("notes", baseNotes, "Remove note headers");
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const idx = el.value.indexOf("part2");
      el.focus({ preventScroll: true });
      el.setSelectionRange(idx, idx + "part2".length);
    });
    const beforeRemove = await noteState();
    expect(beforeRemove.selected).toBe("part2");

    releaseRemove();
    await expect
      .poll(() => runningWorkspaceDocument(page, "notes"))
      .not.toContain("Agent header note 15");
    await expect.poll(() => notes.inputValue()).not.toContain("Agent header note 15");
    const afterRemove = await noteState();
    expect(afterRemove.selected).toBe("part2");
    expect(afterRemove.hasFocus).toBe(true);
    expect(Math.abs(afterRemove.cursorY - beforeRemove.cursorY)).toBeLessThanOrEqual(2);

    // 3. Lines changed below: cursor and scroll stay put.
    const withBelow = `${baseNotes}Trailing note 1\nTrailing note 2\n`;
    const releaseBelow = await agent.start("notes", withBelow, "Add trailing notes");
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const idx = el.value.indexOf("part2");
      el.focus({ preventScroll: true });
      el.setSelectionRange(idx, idx + "part2".length);
    });
    const beforeBelow = await noteState();
    releaseBelow();
    await expect.poll(() => runningWorkspaceDocument(page, "notes")).toContain("Trailing note 2");
    await expect.poll(() => notes.inputValue()).toContain("Trailing note 2");
    const afterBelow = await noteState();
    expect(afterBelow.selectionStart).toBe(beforeBelow.selectionStart);
    expect(afterBelow.selectionEnd).toBe(beforeBelow.selectionEnd);
    expect(afterBelow.scrollTop).toBe(beforeBelow.scrollTop);

    // 4. Cursor's own line changed: selection stays on unchanged suffix; removed text collapses in place.
    await workspaceUpdated(page);
    if (size.width <= 600) await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(notes).toBeVisible();
    const committed = await runningWorkspaceDocument(page, "notes");
    const ownChanged = committed.replace(
      "Note line 50: keep the story",
      "Note line 50: keep the wonderful story",
    );
    const releaseOwn = await agent.start("notes", ownChanged, "Edit prefix of line 50");
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const idx = el.value.indexOf("part1_part2");
      el.focus({ preventScroll: true });
      el.setSelectionRange(idx, idx + "part1_part2".length);
    });
    const beforeOwn = await noteState();
    releaseOwn();
    await expect.poll(() => runningWorkspaceDocument(page, "notes")).toContain("wonderful story");
    await expect.poll(() => notes.inputValue()).toContain("wonderful story");
    const afterOwn = await noteState();
    expect(afterOwn.selected).toBe("part1_part2");
    expect(Math.abs(afterOwn.cursorY - beforeOwn.cursorY)).toBeLessThanOrEqual(2);

    const ownRemoved = ownChanged.replace(" part1_part2", "");
    const releaseDelOwn = await agent.start("notes", ownRemoved, "Delete suffix of line 50");
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const idx = el.value.indexOf("part1_part2");
      el.focus({ preventScroll: true });
      el.setSelectionRange(idx, idx + "part1_part2".length);
    });
    const beforeDelStart = (await noteState()).selectionStart;
    releaseDelOwn();
    await expect.poll(() => runningWorkspaceDocument(page, "notes")).not.toContain("part1_part2");
    await expect.poll(() => notes.inputValue()).not.toContain("part1_part2");
    const afterDelOwn = await noteState();
    expect(afterDelOwn.selected).toBe("");
    expect(afterDelOwn.selectionStart).toBe(afterDelOwn.selectionEnd);
    expect(afterDelOwn.selectionStart).toBeLessThanOrEqual(beforeDelStart);

    // 5. Unfocused and cursor off-screen: focus stays away (phone keyboard does not open) and scroll follows.
    const withMoreTop = `${inserted}\n${ownRemoved}`;
    const releaseOff = await agent.start("notes", withMoreTop, "Add headers while unfocused");
    const beforeOff = await notes.evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(0, 0);
      el.blur();
      el.scrollTop = 600;
      return { scrollTop: el.scrollTop, focused: document.activeElement === el };
    });
    expect(beforeOff.focused).toBe(false);
    releaseOff();
    await expect
      .poll(() => runningWorkspaceDocument(page, "notes"))
      .toContain("Agent header note 15");
    await expect.poll(() => notes.inputValue()).toContain("Agent header note 15");
    const afterOff = await notes.evaluate((el: HTMLTextAreaElement) => ({
      scrollTop: el.scrollTop,
      focused: document.activeElement === el,
    }));
    expect(afterOff.focused).toBe(false);
    expect(afterOff.scrollTop).toBeGreaterThan(beforeOff.scrollTop + 100);

    // 6. Active IME composition is not disturbed, and both the Agent's lines and composed word survive.
    const releaseIme = await agent.start("notes", ownRemoved, "Remove headers during composition");
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const target = el.value.indexOf("Note line 60:") + "Note line 60:".length;
      el.focus({ preventScroll: true });
      el.setSelectionRange(target, target);
      el.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      el.value = `${el.value.slice(0, target)} nihon${el.value.slice(target)}`;
      el.setSelectionRange(target + 6, target + 6);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          isComposing: true,
          inputType: "insertCompositionText",
          data: " nihon",
        }),
      );
    });
    releaseIme();
    await expect
      .poll(() => runningWorkspaceDocument(page, "notes"))
      .not.toContain("Agent header note 15");
    // While still composing, the DOM value has not been clobbered.
    expect(await notes.inputValue()).toContain("Agent header note 15");
    expect(await notes.inputValue()).toContain("Note line 60: nihon");

    // Finish composition: replaces "nihon" with "日本" and keeps the Agent's removal too.
    await notes.evaluate((el: HTMLTextAreaElement) => {
      const idx = el.value.indexOf(" nihon");
      el.value = `${el.value.slice(0, idx)} 日本${el.value.slice(idx + " nihon".length)}`;
      el.setSelectionRange(idx + " 日本".length, idx + " 日本".length);
      el.dispatchEvent(new CompositionEvent("compositionend", { data: " 日本" }));
    });
    await expect.poll(() => notes.inputValue()).not.toContain("Agent header note 15");
    expect(await notes.inputValue()).toContain("Note line 60: 日本");
    const afterIme = await noteState();
    expect(afterIme.hasFocus).toBe(true);
    expect(afterIme.beforeCursor).toContain("日本");
  });
}
