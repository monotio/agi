import type { Page } from "@playwright/test";
import { providerReply } from "../../test/provider-stream.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import {
  focusWorkspaceLogic,
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  runningWorkspaceDocument,
  storedDocument,
  workspaceDocument,
  workspaceDocumentEnd,
} from "./workspaceShared.ts";

// Applying an Agent change never costs the creator an unsaved edit. An edit elsewhere in the
// same text is combined with the change, and the workspace says so. An edit that clashes is
// asked about before anything is applied, and automatic Apply waits for that answer.

const SIZES = [
  { width: 1280, height: 720, tag: "" },
  { width: 390, height: 844, tag: " @phone" },
];
/** The line the test provider's Agent rewrites in LOGIC 1, and what it writes there. */
const LOOK =
  "You stand in a sunny clearing. A path leads past a grey cottage and a big leafy tree.";
const AGENT = 'print("Welcome sign")';
const MINE = "// my own line";

async function unsavedEdits(page: Page) {
  // A page that just reloaded opens its project a moment after the game shows.
  await page.waitForFunction(
    () =>
      (
        window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession | null } }
      ).__AGI_PROJECT__.getSession() !== null,
  );
  return page.evaluate(async () => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const drafts = probe.__AGI_PROJECT__.getSession().drafts();
    await drafts.ready;
    const text = (edits: readonly { key: string; content: unknown }[]) =>
      Object.fromEntries(edits.map(({ key, content }) => [key, String(content)]));
    return { pending: text(drafts.changes()), waiting: text(drafts.waiting()) };
  });
}

/** A new starter project open in Create on LOGIC 1, with the test provider's Agent. */
async function starter(
  page: Page,
  name: string,
  { asksFirst = true, scripted = false } = {},
): Promise<string> {
  await isolateStorage(page);
  if (asksFirst) await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(
    page,
    scripted ? { provider: "openai", key: "placeholder" } : { provider: "stub" },
  );
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(name);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
  await workspaceSaved(page);
  await openWorkspaceLogic(page);
  return page.evaluate(() => location.hash.split("/")[1]!);
}

/** The creator adds a line at the end of LOGIC 1, far from the line the Agent rewrites. */
async function typeAtEnd(page: Page): Promise<void> {
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.insertText(`\n${MINE}`);
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain(MINE);
  await workspaceSaved(page);
}

/** The creator rewrites the line the Agent is about to rewrite. */
async function rewriteLook(page: Page, from = LOOK, to = "My own clearing."): Promise<string> {
  const mine = (await workspaceDocument(page, "logic:1")).replace(from, to);
  await replaceWorkspaceDocument(page, "logic:1", mine, false);
  await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(mine);
  await workspaceSaved(page);
  return mine;
}

/** The text the open LOGIC editor holds, whatever part of it is scrolled into view. */
async function editorText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    const shown = monaco.editor
      .getEditors()
      .filter((editor) => (editor.getDomNode()?.getClientRects().length ?? 0) > 0);
    if (shown.length !== 1) throw new Error(`Expected one LOGIC editor, found ${shown.length}`);
    return shown[0]!.getValue();
  });
}

async function openAgent(page: Page): Promise<void> {
  const panel = page.getByTestId("workspace-agent-panel");
  if (!(await panel.isVisible())) await page.getByTestId("workspace-agent").click();
  await expect(panel).toBeVisible();
}

/** Phones show the Agent in place of the workspace, so it closes to show the editor. */
async function showWorkspace(page: Page): Promise<void> {
  if (page.viewportSize()!.width > 600) return;
  await page.getByTestId("workspace-agent-panel").getByTestId("agent-panel-close").click();
}

async function askForSign(page: Page): Promise<void> {
  await openAgent(page);
  await page.getByTestId("agent-message").fill("Add a welcome sign");
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test("Apply with no unsaved edit asks nothing and the editor shows the Agent's text", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[0]!);
  await starter(page, "Apply plain");
  await askForSign(page);
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
  await expect(page.getByTestId("agent-clash")).toHaveCount(0);
  await expect(page.getByTestId("kept-edits")).toHaveCount(0);
  await expect.poll(() => editorText(page)).toBe(await runningWorkspaceDocument(page, "logic:1"));
  expect(await editorText(page)).toContain(AGENT);
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: {} });
});

for (const size of SIZES)
  test(`Apply combines the Agent's change with an unsaved edit elsewhere in the same LOGIC, and says so ${size.width}${size.tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const projectId = await starter(page, "Apply combined");
    await typeAtEnd(page);
    const mine = await workspaceDocument(page, "logic:1");
    await askForSign(page);
    await expect(page.getByTestId("agent-review")).toBeVisible();
    await page.getByTestId("agent-approve").click();
    await expect(page.getByTestId("agent-review")).toHaveCount(0);
    await expect(page.getByTestId("agent-clash")).toHaveCount(0);
    await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
    await showWorkspace(page);

    // The game took the Agent's change, and the edit still waiting for Update holds both.
    const game = await runningWorkspaceDocument(page, "logic:1");
    expect(game).toContain(AGENT);
    expect(game).not.toContain(MINE);
    const notice = page.getByTestId("kept-edits");
    await expect(notice).toHaveText(
      /^Your edit to LOGIC 1 was combined with the game's change\.\s*Undo$/,
    );
    const combined = (await unsavedEdits(page)).pending["logic:1"]!;
    expect(combined).toContain(AGENT);
    expect(combined).toContain(MINE);
    await expect.poll(() => editorText(page)).toBe(combined);
    await expect(page.getByTestId("workspace-pending")).toBeVisible();
    await expect(notice).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: test.info().outputPath(`combined-notice-${size.width}.png`),
      animations: "disabled",
    });

    // Undo in the editor takes the Agent's later change out and leaves my typing; Redo returns it.
    if (size.width > 600) {
      await focusWorkspaceLogic(page);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => editorText(page)).toBe(mine);
      expect(await runningWorkspaceDocument(page, "logic:1")).not.toContain(AGENT);
      await expect(notice).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(() => editorText(page)).toBe(combined);
      await expect(notice).toHaveCount(1);
      await expect.poll(() => workspaceDocument(page, "logic:1")).toBe(combined);
    }

    await workspaceUpdated(page);
    expect(await runningWorkspaceDocument(page, "logic:1")).toBe(combined);
    await expect(notice).toHaveCount(0);
    await page.reload();
    await workspaceSaved(page);
    expect(await storedDocument(page, projectId, "logic:1")).toBe(combined);
    expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: {} });
  });

test("Apply over an edit left from an earlier visit keeps both, and I edit and save again", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[0]!);
  const projectId = await starter(page, "Apply over a leftover");
  await typeAtEnd(page);
  // The edit waits for Update while the page closes and opens again.
  await page.reload();
  await workspaceSaved(page);
  await openWorkspaceLogic(page);
  expect((await unsavedEdits(page)).pending["logic:1"]).toContain(MINE);

  await askForSign(page);
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await expect(page.getByTestId("agent-clash")).toHaveCount(0);
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
  await expect(page.getByTestId("kept-edits")).toHaveText(
    /^Your edit to LOGIC 1 was combined with the game's change\.\s*Undo$/,
  );
  expect(await runningWorkspaceDocument(page, "logic:1")).toContain(AGENT);

  // I go on typing in the combined text, and Update saves all three.
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await page.keyboard.type("\n// typed after Apply");
  await expect.poll(() => workspaceDocument(page, "logic:1")).toContain("// typed after Apply");
  await workspaceUpdated(page);
  await page.reload();
  await workspaceSaved(page);
  const saved = (await storedDocument(page, projectId, "logic:1"))!;
  expect(saved).toContain(AGENT);
  expect(saved).toContain(MINE);
  expect(saved).toContain("// typed after Apply");
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: {} });
});

test("Undo in the LOGIC editor never shows a text without a change the game holds", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[0]!);
  await starter(page, "Apply then Undo");
  const original = await runningWorkspaceDocument(page, "logic:1");
  await typeAtEnd(page);
  await askForSign(page);
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await expect.poll(() => editorText(page)).toContain(AGENT);
  /** The editor and the unsaved edit agree, and hold the Agent's change while the game does. */
  const followsGame = async () => {
    const shown = await editorText(page);
    const game = await runningWorkspaceDocument(page, "logic:1");
    return (
      shown === (await workspaceDocument(page, "logic:1")) &&
      shown.includes(AGENT) === game.includes(AGENT)
    );
  };
  await focusWorkspaceLogic(page);
  // The latest step goes first: the Agent's change in the game, then the line I typed before it.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toBe(original);
  await expect.poll(followsGame).toBe(true);
  expect(await editorText(page)).toContain(MINE);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => editorText(page)).toBe(original);
  await expect(page.getByTestId("workspace-undo")).toBeDisabled();
  // Redo goes the same way forward: my line first, then the Agent's change with my line over it.
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => editorText(page)).toContain(MINE);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(original);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => runningWorkspaceDocument(page, "logic:1")).toContain(AGENT);
  await expect.poll(followsGame).toBe(true);
  expect(await editorText(page)).toContain(MINE);
  await expect(page.getByTestId("workspace-redo")).toBeDisabled();
});

test("Undo on the combined notice puts my own text beside the game's version", async ({ page }) => {
  await page.setViewportSize(SIZES[0]!);
  await starter(page, "Apply set apart");
  await typeAtEnd(page);
  const mine = await workspaceDocument(page, "logic:1");
  await askForSign(page);
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await page.getByTestId("combined-undo").click();
  const choice = page.getByTestId("waiting-edit-choice").filter({ visible: true });
  await expect(choice).toHaveAccessibleName("Two versions of LOGIC 1");
  await expect(choice).toContainText("LOGIC 1 changed in the game after your unsaved edit.");
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: { "logic:1": mine } });
  expect(await runningWorkspaceDocument(page, "logic:1")).toContain(AGENT);
  await choice.getByRole("button", { name: "Use the game's version", exact: true }).click();
  await expect(choice).toHaveCount(0);
  expect((await unsavedEdits(page)).waiting).toEqual({});
  const kept = await workspaceDocument(page, "logic:1");
  expect(kept).toBe(await runningWorkspaceDocument(page, "logic:1"));
  expect(kept).toContain(AGENT);
  await expect.poll(() => editorText(page)).toBe(kept);
});

for (const size of SIZES)
  test(`Apply asks before applying over an unsaved edit that clashes, and each answer does what it says ${size.width}${size.tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const projectId = await starter(page, "Apply clash");
    const mine = await rewriteLook(page);
    const before = await runningWorkspaceDocument(page, "logic:1");
    await askForSign(page);
    await expect(page.getByTestId("agent-review")).toBeVisible();
    await page.getByTestId("agent-approve").click();
    const question = page.getByTestId("agent-clash").filter({ visible: true });
    await expect(question).toContainText(
      "Your unsaved edit to first_room · LOGIC 1 clashes with these changes. Apply, then choose which version to keep.",
    );
    await expect(question).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("agent-review")).toBeVisible();
    await expect(page.getByTestId("agent-approve")).toHaveCount(0);
    expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
    await page.screenshot({
      path: test.info().outputPath(`clash-question-${size.width}.png`),
      animations: "disabled",
    });

    // Cancel leaves the review and the edit as they were.
    await question.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(page.getByTestId("agent-review")).toBeVisible();
    await expect(page.getByTestId("agent-review-outcome")).toHaveCount(0);
    expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
    expect(await unsavedEdits(page)).toEqual({ pending: { "logic:1": mine }, waiting: {} });

    // Apply asks again. Apply and choose applies the change and keeps both versions.
    await page.getByTestId("agent-approve").filter({ visible: true }).click();
    await question.getByRole("button", { name: "Apply and choose", exact: true }).click();
    await expect(page.getByTestId("agent-review")).toHaveCount(0);
    await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
    const applied = await runningWorkspaceDocument(page, "logic:1");
    expect(applied).toContain(AGENT);
    expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: { "logic:1": mine } });
    await showWorkspace(page);
    const choice = page.getByTestId("waiting-edit-choice").filter({ visible: true });
    await expect(choice).toContainText("LOGIC 1 changed in the game after your unsaved edit.");
    await choice.getByRole("button", { name: "Keep my edit", exact: true }).click();
    await expect(choice).toHaveCount(0);
    await workspaceUpdated(page);
    await page.reload();
    await workspaceSaved(page);
    expect(await storedDocument(page, projectId, "logic:1")).toBe(mine);
  });

/** The Agent's change waits for Apply while the creator updates the same line. */
async function bothChanged(page: Page, name: string): Promise<string> {
  await starter(page, name);
  await askForSign(page);
  const review = page.getByTestId("agent-review");
  await expect(review).toBeVisible();
  const phone = page.viewportSize()!.width < 600;
  if (phone) await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await showWorkspace(page);
  const mine = await rewriteLook(page);
  await workspaceUpdated(page);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(mine);
  await openAgent(page);
  // In the chat Apply opens the review, where the two versions are.
  if (phone) await page.getByTestId("agent-approve").click();
  await expect(review).toContainText(
    "You and the Agent both changed this. Which version do you want?",
  );
  await expect(page.getByTestId("agent-approve").filter({ visible: true })).toBeDisabled();
  await expect(page.getByTestId("agent-reject").filter({ visible: true })).toBeEnabled();
  await page.screenshot({
    path: test.info().outputPath(`both-changed-${page.viewportSize()!.width}.png`),
    animations: "disabled",
  });
  return mine;
}

test("I keep my line when the Agent changed it too, and pick My version 390 @phone", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[1]!);
  const mine = await bothChanged(page, "My version");
  await page.getByTestId("agent-review").getByRole("radio", { name: "My version" }).click();
  await page.getByTestId("agent-approve").filter({ visible: true }).click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  await workspaceSaved(page);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(mine);
});

test("I pick the Agent's version by keyboard, and the pick stays when Apply asks about my typing 1280 @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[0]!);
  await bothChanged(page, "The Agent's version");
  const typed = await rewriteLook(page, "My own clearing.", "My second clearing.");
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await page.getByRole("button", { name: "Agent settings", exact: true }).click();
  await page.getByTestId("agent-auto-approve").click();
  await expect(page.getByTestId("agent-auto-approve")).toHaveAttribute("aria-checked", "true");

  const review = page.getByTestId("agent-review");
  const apply = page.getByTestId("agent-approve").filter({ visible: true });
  await apply.click();
  await page.getByTestId("agent-reject").filter({ visible: true }).focus();
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(review.getByRole("radio", { name: "My version" })).toBeFocused({ timeout: 100 });
  }).toPass();
  await page.keyboard.press("ArrowRight");
  const agents = review.getByRole("radio", { name: "The Agent's version" });
  await expect(agents).toBeChecked();
  await expect(apply).toBeEnabled();
  await apply.click();
  const question = page.getByTestId("agent-clash").filter({ visible: true });
  await expect(question).toBeVisible();
  await expect(agents).toBeChecked();
  await question.getByRole("button", { name: "Apply and choose", exact: true }).click();
  await expect(review).toHaveCount(0);
  await workspaceSaved(page);
  expect(await runningWorkspaceDocument(page, "logic:1")).toContain(AGENT);
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: { "logic:1": typed } });
});

type Part = { key: string; content: string | null };
/** The creator's Update, also of parts that no editor has open. */
const update = (page: Page, ...changes: Part[]) =>
  page.evaluate(async (changes) => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const session = probe.__AGI_PROJECT__.getSession();
    const { status } = await session.submit({
      proposal: session.model.propose(session.model.capture(), "Mine", changes),
      label: "Mine",
      origin: "logic",
      author: "creator",
    });
    if (status !== "committed") throw new Error(`The Update went wrong: ${status}`);
  }, changes);

/**
 * Sends a message, which the Agent answers with these changes, once `after` allows it. Meanwhile I
 * update the game. When it `hangs`, its next answer never comes.
 */
async function scriptedAgent(page: Page) {
  let next: { mine?: Part[]; agents: Part[]; after?: Promise<void>; hangs?: boolean } | undefined;
  let hangs = false;
  let request = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    if (hangs) return;
    const turn = next;
    next = undefined;
    hangs = turn?.hangs === true;
    await turn?.after;
    if (turn?.mine) await update(page, ...turn.mine);
    const id = `r${++request}`;
    const said = { type: "output_text", text: "Done." };
    const output = turn
      ? {
          type: "function_call",
          call_id: id,
          name: "propose_changes",
          arguments: JSON.stringify({ label: "Agent", changes: turn.agents }),
        }
      : { type: "message", role: "assistant", content: [said] };
    await route.fulfill(providerReply("openai", { id, output: [output] }));
  });
  return async (text: string, turn: NonNullable<typeof next>) => {
    next = turn;
    await page.getByTestId("agent-message").fill(text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
  };
}

test("while I have a version to pick, my next message and Continue wait for that 390 @phone", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[1]!);
  await starter(page, "Pick first", { asksFirst: false, scripted: true });
  const logic = await runningWorkspaceDocument(page, "logic:1");
  const line = (text: string): Part => ({ key: "logic:1", content: logic.replace(LOOK, text) });
  const agents = line("The Agent's clearing.");
  const ask = await scriptedAgent(page);
  let requests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/responses")) requests++;
  });
  await openAgent(page);
  await ask("Make it a dark clearing", {
    mine: [line("My own clearing.")],
    agents: [agents],
    hangs: true,
  });
  const panel = page.getByTestId("workspace-agent-panel");
  const review = page.getByTestId("agent-review");
  const mine = review.getByRole("radio", { name: "My version" });
  const said = panel.getByRole("alert").filter({ hasText: "Pick a version first." });
  await expect.poll(() => requests).toBe(2);
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(mine).toBeVisible();
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await panel.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(said).toBeVisible();
  await expect(mine).toBeFocused();
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await page.getByTestId("agent-message").fill("Now add a pond");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(said).toBeVisible();
  await expect(mine).toBeFocused();
  await expect(page.getByTestId("agent-message")).toHaveValue("Now add a pond");
  await page.screenshot({
    path: test.info().outputPath("pick-first-390.png"),
    animations: "disabled",
  });
  // Art for the Agent is a message too.
  await panel.getByTestId("agent-attach-reference").click();
  const upload = page.getByTestId("reference-upload");
  const { encodePngRgb } = await import("../../src/picture/png.ts");
  await upload.getByTestId("reference-room-file").setInputFiles({
    name: "pond.png",
    mimeType: "image/png",
    buffer: Buffer.from(encodePngRgb(1, 1, new Uint8Array([0, 0, 170]))),
  });
  await upload.getByTestId("reference-brief").fill("A pond like this");
  await upload.getByTestId("reference-attach").click();
  await upload.getByTestId("reference-send").click();
  await expect(upload.getByTestId("reference-error")).toHaveText("Pick a version first.");
  await upload.getByRole("button", { name: "Close", exact: true }).click();
  expect(requests).toBe(2);

  // After my pick both go on.
  await review.getByRole("radio", { name: "The Agent's version" }).click();
  await page.getByTestId("agent-approve").filter({ visible: true }).click();
  await expect(review).toHaveCount(0);
  await expect(said).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-message")).toHaveValue("");
  await expect.poll(() => requests).toBe(3);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(agents.content);
});

test("a pick does not answer the question of a later review", async ({ page }) => {
  await page.setViewportSize(SIZES[0]!);
  await starter(page, "Later review", { scripted: true });
  const logic = await runningWorkspaceDocument(page, "logic:1");
  const line = (text: string): Part => ({ key: "logic:1", content: logic.replace(LOOK, text) });
  const [mine, agents] = [line("My own clearing."), line("The Agent's clearing.")];
  const ask = await scriptedAgent(page);
  await openAgent(page);
  await ask("Make it a dark clearing", { mine: [mine], agents: [agents] });
  const review = page.getByTestId("agent-review");
  await review.getByRole("radio", { name: "The Agent's version" }).click();
  await page.getByTestId("agent-reject").filter({ visible: true }).click();
  await expect(review).toHaveCount(0);
  await update(page, { key: "logic:1", content: logic });
  await ask("Make it a dark clearing again", { agents: [agents] });
  await expect(review).toBeVisible();
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await update(page, mine);
  await page.getByTestId("agent-approve").click();
  await expect(review.getByRole("radio", { name: "My version" })).toBeFocused();
  for (const radio of await review.getByRole("radio").all()) await expect(radio).not.toBeChecked();
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(mine.content);
});

for (const size of SIZES)
  for (const mode of ["Create", "Play"])
    test(`with the Agent closed its button says that a change waits for me, in ${mode} ${size.width}${size.tag}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await starter(page, "Closed", { asksFirst: false, scripted: true });
      const logic = await runningWorkspaceDocument(page, "logic:1");
      const line = (text: string): Part => ({ key: "logic:1", content: logic.replace(LOOK, text) });
      const ask = await scriptedAgent(page);
      await openAgent(page);
      let answer = () => {};
      const closed = new Promise<void>((resolve) => (answer = resolve));
      await ask("Make it a dark clearing", {
        mine: [line("My own clearing.")],
        agents: [line("The Agent's clearing.")],
        after: closed,
      });
      await page.getByTestId("agent-panel-close").click();
      if (mode === "Play") await page.getByRole("radio", { name: "Play", exact: true }).click();
      const button = page.getByTestId(mode === "Play" ? "menu-agent" : "workspace-agent");
      const dot = () => button.evaluate((node) => getComputedStyle(node, "::after").width);
      await expect(button).toHaveAccessibleName("Agent");
      expect(await dot()).toBe("auto");
      answer();
      await expect(button).toHaveAccessibleName("Agent, a change waits for you");
      expect(await dot()).toBe("6px");
      await page.screenshot({
        path: test.info().outputPath(`waits-${mode}-${size.width}.png`),
        animations: "disabled",
      });
      await button.click();
      const review = page.getByTestId("agent-review");
      await expect(review).toBeVisible();
      if (mode === "Play") return;
      await page.getByTestId("agent-reject").filter({ visible: true }).click();
      await expect(review).toHaveCount(0);
      if (size.tag) await page.getByTestId("agent-panel-close").click();
      await expect(button).toHaveAccessibleName("Agent");
      expect(await dot()).toBe("auto");
    });

test("when I kept my line and then ask for the Agent's after all, Apply puts it in", async ({
  page,
}) => {
  await page.setViewportSize(SIZES[0]!);
  await starter(page, "After all", { scripted: true });
  const logic = await runningWorkspaceDocument(page, "logic:1");
  const line = (text: string): Part => ({ key: "logic:1", content: logic.replace(LOOK, text) });
  const [mine, agents] = [line("My own clearing."), line("The Agent's clearing.")];
  const ask = await scriptedAgent(page);
  await openAgent(page);
  await ask("Make it a dark clearing", { mine: [mine], agents: [agents] });
  const review = page.getByTestId("agent-review");
  const apply = page.getByTestId("agent-approve").filter({ visible: true });
  await review.getByRole("radio", { name: "My version" }).click();
  await apply.click();
  await expect(review).toHaveCount(0);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(mine.content);
  await ask("Use your line after all", { agents: [agents] });
  await expect(review).toBeVisible();
  await expect(review.getByRole("radiogroup")).toHaveCount(0);
  await apply.click();
  await expect(review).toHaveCount(0);
  await expect(page.getByTestId("agent-review-outcome").last()).toHaveText("Applied");
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(agents.content);
});

for (const size of SIZES)
  test(`with the settings of a new user a step goes in beside my Update, and where we both changed a part I see both versions ${size.width}${size.tag || " @webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await starter(page, "New user", { asksFirst: false, scripted: true });
    const names = JSON.parse(await runningWorkspaceDocument(page, "bindings")) as object;
    const flag = (num: number): Part => ({
      key: "bindings",
      content: JSON.stringify({ ...names, gate: { kind: "flag", num } }),
    });
    const drawing = (colour: number, key = "picture:2"): Part => ({
      key,
      content: `vis ${colour}\nfill 0,0\nend\n`,
    });
    const notes = (content: string | null): Part => ({ key: "notes", content });
    const logic = await runningWorkspaceDocument(page, "logic:1");
    const line = (text: string): Part => ({ key: "logic:1", content: logic.replace(LOOK, text) });
    const ask = await scriptedAgent(page);
    await openAgent(page);
    await ask("Draw a second picture", {
      mine: [notes("My notes")],
      agents: [drawing(1)],
    });
    await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied automatically");
    expect(await runningWorkspaceDocument(page, "picture:2")).toBe(drawing(1).content);
    expect(await runningWorkspaceDocument(page, "notes")).toBe("My notes");

    await expect(page.getByTestId("agent-message")).toBeEnabled();
    await ask("Make it a dark clearing", {
      mine: [
        line("My own clearing."),
        { key: "picture:2", content: null },
        flag(60),
        notes("My later notes"),
      ],
      agents: [line("The Agent's clearing."), drawing(4), flag(61), notes(null)],
    });
    const review = page.getByTestId("agent-review");
    await expect(review.getByRole("radiogroup")).toHaveCount(4);
    const part = (name: string) => review.locator("article").filter({ hasText: name });
    await expect(part("PICTURE 2")).toContainText("You deleted this.");
    await expect(part("PICTURE 2").locator("img")).toHaveCount(1);
    await expect(part("Notes")).toContainText("The Agent deleted this.");
    const state = part("Game state");
    await expect(state).toContainText("Lines marked");
    for (const num of [60, 61]) {
      const entry = `"gate": { "kind": "flag", "num": ${num} }`;
      await expect(state.locator(".view-line").filter({ hasText: entry }).last()).toHaveText(entry);
    }
    await part("PICTURE 2").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath(`new-user-${size.width}.png`),
      animations: "disabled",
    });

    // From the chat, Apply takes the keyboard to the first choice.
    await page.getByRole("button", { name: "Back to chat", exact: true }).click();
    await page.getByTestId("agent-approve").press("Enter");
    await expect(review.getByRole("radio", { name: "My version" }).first()).toBeFocused();

    // A pick belongs to its two versions: my Update of another part leaves it alone.
    const pick = (name: string, side: string) => part(name).getByRole("radio", { name: side });
    await pick("PICTURE 2", "My version").click();
    await pick("Game state", "My version").click();
    await update(page, drawing(5, "picture:3"), flag(62));
    await expect(pick("Game state", "My version")).not.toBeChecked();
    await expect(pick("PICTURE 2", "My version")).toBeChecked();
    await pick("Game state", "My version").click();
    await pick("Notes", "My version").click();
    await pick("LOGIC 1", "The Agent's version").click();
    await page.getByTestId("agent-approve").filter({ visible: true }).click();
    await expect(review).toHaveCount(0);
    expect(await runningWorkspaceDocument(page, "logic:1")).toContain("The Agent's clearing.");
    expect(await runningWorkspaceDocument(page, "bindings")).toBe(flag(62).content);
    expect(await runningWorkspaceDocument(page, "notes")).toBe("My later notes");
  });

test("automatic Apply waits when an unsaved edit clashes, and says why", async ({ page }) => {
  await page.setViewportSize(SIZES[0]!);
  const projectId = await starter(page, "Apply automatic clash");
  const mine = await rewriteLook(page);
  const before = await runningWorkspaceDocument(page, "logic:1");
  await openAgent(page);
  await page.getByRole("button", { name: "Agent settings", exact: true }).click();
  await page.getByTestId("agent-auto-approve").click();
  await expect(page.getByTestId("agent-auto-approve")).toHaveAttribute("aria-checked", "true");
  await askForSign(page);
  const question = page.getByTestId("agent-clash").filter({ visible: true });
  await expect(question).toContainText(
    "These changes wait for your answer. Your unsaved edit to first_room · LOGIC 1 clashes with them. Apply, then choose which version to keep.",
  );
  await expect(page.getByTestId("agent-review-outcome")).toHaveCount(0);
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(before);
  expect(await unsavedEdits(page)).toEqual({ pending: { "logic:1": mine }, waiting: {} });
  await page.screenshot({
    path: test.info().outputPath("automatic-clash-1280.png"),
    animations: "disabled",
  });

  await question.getByRole("button", { name: "Apply and choose", exact: true }).click();
  await expect(question).toHaveCount(0);
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
  const applied = await runningWorkspaceDocument(page, "logic:1");
  expect(applied).toContain(AGENT);

  // While I still have two versions to choose from, the next change to that part waits too.
  await page.getByTestId("agent-message").fill("Add a welcome sign that answers look at sign");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(question).toContainText(
    "These changes wait for your answer. Your unsaved edit to first_room · LOGIC 1 clashes with them. Apply, then choose which version to keep.",
  );
  expect(await runningWorkspaceDocument(page, "logic:1")).toBe(applied);
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: { "logic:1": mine } });
  await page.screenshot({
    path: test.info().outputPath("second-clash-1280.png"),
    animations: "disabled",
  });
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByTestId("agent-reject").filter({ visible: true }).click();
  await expect(page.getByTestId("agent-review")).toHaveCount(0);
  // The game keeps the Agent's text and my edit keeps waiting across a reopening.
  await workspaceSaved(page);
  await page.reload();
  await workspaceSaved(page);
  expect(await storedDocument(page, projectId, "logic:1")).toBe(applied);
  expect(await unsavedEdits(page)).toEqual({ pending: {}, waiting: { "logic:1": mine } });
});
