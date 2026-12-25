import { checkWordsAgentHandoff } from "./wordsAgentShared.ts";
import { providerReply } from "../../test/provider-stream.ts";
import type { Locator, Page } from "@playwright/test";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { test, expect } from "./test.ts";
import {
  isolateStorage,
  textHook,
  configureAi,
  savePlayProgress,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import { replaceWorkspaceDocument, workspaceDocument } from "./workspaceShared.ts";

test("WORDS shortcut opens the shared agent at 1440 @webkit-desktop", async ({ page }) => {
  await checkWordsAgentHandoff(page, 1440, 900);
});

test("Suggest sentences names the room and sends its PICTURE before the room analysis answers", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.Worker = new Proxy(Worker, {
      construct(Target, args: ConstructorParameters<typeof Worker>) {
        const worker = new Target(...args);
        // This room analysis never answers.
        if (String(args[0]).includes("roomAnalysis.worker"))
          Object.defineProperty(worker, "onmessage", { set() {} });
        return worker;
      },
    });
  });
  await checkWordsAgentHandoff(page, 1440, 900);
  await expect(page.getByTestId("parts-list")).toHaveAttribute("data-analysis", "pending");
  await expect(page.getByTestId("play-room")).toHaveText("Meadow · Room 1");
  const panel = page.getByTestId("workspace-agent-panel");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await panel.getByText("Request details").first().click();
  await expect(panel.locator(".agent-panel__task-context").first()).toContainText(
    "PICTURE picture:1",
  );
});

test("Words sentence, local playtest miss and Same as at 1440 @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Words proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  if ((await textHook(page)).modal) {
    await page.getByTestId("input-line").focus();
    await page.keyboard.press("Enter");
  }
  await page.getByTestId("part-words").click();
  const editor = page.getByTestId("workspace-words-editor");
  await expect(editor).toBeVisible();
  const sentence = editor.getByRole("textbox", { name: "A sentence a player might type" });
  await sentence.fill("inspect around");
  await expect(page.getByTestId("sentence-parse")).toContainText("new word");
  await expect(page.getByTestId("sentence-parse")).toContainText("not read");
  await editor.getByRole("button", { name: "Type it in the game ↵", exact: true }).click();
  await expect(page.getByTestId("player-sentence")).toContainText("inspect around");
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await page
    .getByTestId("player-sentence")
    .getByRole("button", { name: "Teach “inspect”…", exact: true })
    .click();
  const teaching = editor.getByRole("form", { name: "Teach inspect", exact: true });
  await expect(teaching).toBeVisible();
  await teaching.getByLabel("Same as…", { exact: true }).check();
  const choose = teaching.getByRole("combobox", { name: "Same meaning" });
  await expect(choose).toHaveValue("");
  await choose.selectOption("100");
  await teaching.getByLabel("The game says…", { exact: true }).fill("You look around.");
  await teaching.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByTestId("player-sentence")).toHaveCount(0);
  await sentence.fill("inspect");
  await expect(page.getByTestId("sentence-parse")).toContainText("Word group 100");
  await expect(page.getByTestId("sentence-outcome")).toContainText("LOGIC 1");
  await expect(page.getByTestId("workspace-saved")).toBeVisible();
  await expect(page.getByTestId("workspace-saved")).toHaveText(/^(?:Saved|Draft saved)$/);
  await expect(page.getByTestId("sentence-outcome")).toContainText("Answers “You stand");
  const meaning = editor.locator('[data-word-group="100"]');
  await expect(meaning.locator(".head")).toHaveText(/look/);
  const singleUse = editor.locator('[data-word-group="101"] .meaning-uses');
  await expect(singleUse).toContainText("1 use");
  await expect(singleUse).not.toContainText("1 uses");
  await expect(page.getByTestId("sentence-outcome")).toContainText(
    "when the game's state allows it",
  );
  await workspaceUpdated(page);
  await sentence.focus();
  await page.mouse.move(0, 0);
  const move = meaning.getByRole("button", { name: "Move to… inspect", exact: true });
  await expect(move).toHaveCSS("opacity", "0");
  await move.focus();
  await expect(move).toHaveCSS("opacity", "1");
  await meaning.locator(".word-chip").filter({ hasText: "inspect" }).hover();
  await expect(move).toHaveCSS("opacity", "1");
  await sentence.focus();
  await editor.getByRole("button", { name: "Type it in the game ↵", exact: true }).click();
  // The 30-column print window wraps this line after "sunny" (docs/fidelity.md F-text-01).
  await expect
    .poll(async () => (await textHook(page)).rows.join("\n"))
    .toMatch(/You stand in a sunny\s+clearing/);
  await expect(page.getByTestId("player-sentence")).toHaveCount(0);
  await editor.getByRole("textbox", { name: "Find a word", exact: true }).fill("100");
  await expect(editor.locator(".meaning-row")).toHaveCount(1);
  await editor.getByRole("textbox", { name: "Find a word", exact: true }).fill("");
  await page.screenshot({ path: test.info().outputPath(`chromium-1440-words.png`) });
  await page.getByTestId("workspace-focus").click();
  await meaning.locator(".word-chip").filter({ hasText: "inspect" }).hover();
  await editor.getByRole("button", { name: "Move to… inspect", exact: true }).click();
  await editor.getByRole("combobox", { name: "Destination meaning", exact: true }).focus();
  await page.keyboard.press("Escape");
  await expect(editor.getByRole("form", { name: "Move to…" })).toHaveCount(0);
  await sentence.focus();
  await page.keyboard.press("Escape");
  await expect(page.locator(".play-area")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator(".play-area")).toBeVisible();
});

test("WORDS row actions, agent drawer prompts and tester choices", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor");
  const row = words.locator('[data-word-group="100"]');
  const suggest = row.getByRole("button", { name: "Suggest", exact: true });
  const plus = row.getByRole("button", { name: "Add word", exact: true });
  await words.getByRole("textbox", { name: "Find a word", exact: true }).focus();
  await page.mouse.move(0, 0);
  await expect(suggest).toHaveCSS("opacity", "0");
  await expect(plus).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(suggest).toHaveCSS("opacity", "1");
  await expect(plus).toHaveCSS("opacity", "1");
  await page.screenshot({ path: test.info().outputPath("words-hover-1440.png") });
  await page.mouse.move(0, 0);
  await plus.focus();
  await expect(suggest).toHaveCSS("opacity", "1");
  await plus.click();
  await expect(row.getByRole("textbox")).toBeFocused();
  await row.getByRole("textbox").press("Escape");
  await expect(row.getByRole("textbox")).toHaveCount(0);

  // Suggest opens the agent drawer with a prepared request; Send runs it.
  await suggest.click();
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel).toBeVisible();
  const composer = panel.getByTestId("agent-message");
  await expect(composer).toHaveValue("Suggest words for look");
  await page.screenshot({ path: test.info().outputPath("words-suggest-prefill-1440.png") });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel).toContainText("Suggested inspect, check");
  await page.screenshot({ path: test.info().outputPath("words-suggestions-1440.png") });
  await panel.getByTestId("agent-panel-close").click();
  await expect(panel).toBeHidden();

  const sentence = words.getByRole("textbox", { name: "A sentence a player might type" });
  await sentence.fill("look");
  await expect(page.getByTestId("sentence-parse")).toContainText("Word group 100");
  await words.getByRole("button", { name: "Suggest sentences", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(composer).toHaveValue("Predict what players will try in Meadow");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel).toContainText("Predicted 2 commands players will try in Meadow");
  await page.screenshot({ path: test.info().outputPath("words-predict-1440.png") });
  await panel.getByTestId("agent-panel-close").click();
  await expect(panel).toBeHidden();

  await sentence.fill("climb tree");
  const verdict = page.getByTestId("sentence-outcome");
  await expect(verdict).toContainText("“climb” is a new word, so the game stops reading there.");
  await expect(verdict.getByRole("button", { name: "New meaning", exact: true })).toBeHidden();
  await verdict.getByRole("button", { name: "Teach “climb”…", exact: true }).click();
  const teaching = words.getByRole("form", { name: "Teach climb", exact: true });
  await expect(teaching).toBeVisible();
  await expect(teaching.getByLabel("A new thing", { exact: true })).toBeChecked();
  await teaching.getByLabel("Same as…", { exact: true }).check();
  await expect(teaching.getByRole("combobox", { name: "Same meaning" })).toHaveValue("");
  await words
    .getByRole("form", { name: "Teach climb", exact: true })
    .getByRole("button", { name: "Cancel" })
    .click();
  await verdict.getByRole("button", { name: "More", exact: true }).click();
  await expect(verdict.getByRole("button", { name: "New meaning", exact: true })).toBeVisible();
  const newMeaning = verdict.getByRole("button", { name: "New meaning", exact: true });
  await expect
    .poll(() =>
      newMeaning.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
        );
      }),
    )
    .toBe(true);
  await expect(
    verdict.getByRole("button", { name: "Skip it like “the”", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("workspace-saved")).toBeVisible();
  await expect(page.getByTestId("workspace-saved")).toHaveText(/^(?:Saved|Draft saved)$/);
  await page.screenshot({ path: test.info().outputPath("words-tester-1440.png") });
  await verdict.getByRole("button", { name: "Skip it like “the”", exact: true }).click();
  await expect(page.getByTestId("sentence-parse")).toContainText("skipped");
  await sentence.fill("wander");
  await verdict.getByRole("button", { name: "More", exact: true }).click();
  await verdict.getByRole("button", { name: "New meaning", exact: true }).click();
  await expect(page.getByTestId("sentence-parse")).not.toContainText("new word");
  await expect(words.locator(".meaning-row").filter({ hasText: "wander" })).toHaveCount(1);
  await workspaceUpdated(page);
  await savePlayProgress(page);
  await page.getByTestId("workspace-agent").click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Suggest words for look");
  await expect(panel).toContainText("Suggested inspect, check");
  await expect(panel).toContainText("Predict what players will try in Meadow");
  await page.screenshot({ path: test.info().outputPath("words-chat-1440.png") });
  await page.reload();
  await page.getByTestId("workspace-agent").click();
  await expect(panel).toContainText("Suggested inspect, check");
});

test("WORDS prompts open the agent drawer, and the chat shows failures and retries", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  let requests = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prompts: string[] = [];
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    prompts.push(route.request().postData() ?? "");
    if (requests === 1) await held;
    await route.fulfill(
      providerReply("openai", {
        id: `words-${requests}`,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text:
                  requests === 1
                    ? '{"synonyms":'
                    : requests === 2
                      ? '{"synonyms":["inspect"]}'
                      : '{"commands":["look tree"]}',
              },
            ],
          },
        ],
      }),
    );
  });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor");
  const row = words.locator('[data-word-group="100"]');
  await row.hover();
  await row.getByRole("button", { name: "Suggest", exact: true }).click();
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("agent-message")).toHaveValue("Suggest words for look");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByTestId("agent-message")).toBeEnabled();
  await expect(panel.getByTestId("agent-task-controls")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("words-suggesting-1440.png") });
  release();
  await expect(panel).toContainText("The reply’s JSON could not be read.");
  await page.screenshot({ path: test.info().outputPath("words-retry-1440.png") });

  // Retry is the same one-click prompt again, a follow-up in the same chat.
  await panel.getByTestId("agent-panel-close").click();
  await row.hover();
  await row.getByRole("button", { name: "Suggest", exact: true }).click();
  await expect(panel.getByTestId("agent-message")).toHaveValue("Suggest words for look");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel).toContainText("Suggested inspect");
  await panel.getByTestId("agent-panel-close").click();
  await words.getByRole("button", { name: "Suggest sentences", exact: true }).click();
  await expect(panel.getByTestId("agent-message")).toHaveValue(
    "Predict what players will try in Meadow",
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel).toContainText("Predicted 1 command players will try in Meadow");
  expect(requests).toBe(3);
  expect(prompts[0]).toContain("meaning 100");
  expect(prompts[2]).toContain("draw.pic(v50)");
  const user = panel.locator(".agent-panel__message--user").first();
  await expect(user).toBeVisible();
  await expect(user.locator("p").first()).toHaveText("Suggest words for look");
  await expect(user.locator("details")).not.toHaveAttribute("open", "");
  await user.locator("summary").click();
  await expect(user).toContainText("Return a JSON object");
  const reply = panel.locator(".agent-panel__message").filter({ hasText: "Suggested inspect" });
  await reply.locator("summary").click();
  await expect(reply.locator("pre")).toBeVisible();
  await expect(reply.locator("pre")).toHaveText('{"synonyms":["inspect"]}');
  await page.reload();
  await page.getByTestId("workspace-agent").click();
  await expect(panel).toContainText("Suggested inspect");
});

test("Create keeps a missed sentence across reload before WORDS first opens @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  const input = page.getByTestId("input-line");
  if ((await textHook(page)).modal) {
    await input.focus();
    await page.keyboard.press("Enter");
  }
  await input.fill("inspect around");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith("monotio_agi.tried."))
          .map((key) => localStorage.getItem(key))
          .join(""),
      ),
    )
    .toContain("inspect around");
  await page.reload();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.getByTestId("part-words").click();
  await expect(page.getByTestId("player-sentence")).toContainText("inspect around");
});

test("a word with many uses says how many and lists the lines when asked", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await workspaceUpdated(page);
  const boot = await workspaceDocument(page, "logic:1");
  const answers = Array.from({ length: 20 }, (_, n) => `if (said("look")) { print("${n}"); }\n`);
  await replaceWorkspaceDocument(page, "logic:1", `${boot}\n${answers.join("")}`);
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor");
  const row = words.locator('[data-word-group="100"]');
  const uses = row.getByRole("button", { name: /^2\d uses in 1 LOGIC$/ });
  await expect(uses).toHaveAttribute("aria-expanded", "false");
  await expect(row.getByRole("link")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("words-many.png") });
  // A word with a few uses keeps its lines in sight.
  await expect(
    words.locator('[data-word-group="101"] .meaning-uses').getByRole("link"),
  ).toHaveCount(1);
  await uses.click();
  await expect(uses).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => row.getByRole("link").count()).toBeGreaterThanOrEqual(20);
  await row.getByRole("link").last().click();
  await expect(page.getByTestId("workspace-logic-editor").filter({ visible: true })).toBeVisible();
});

test("the status bar gives the sizes of the words and objects files", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  const files = createStarterProject("starter").files();
  const status = page.locator(".workspace-status");
  for (const [part, file] of [
    ["words", "WORDS.TOK"],
    ["inventory", "OBJECT"],
  ] as const) {
    await page.getByTestId(`part-${part}`).click();
    await expect(status).toContainText(`${files.get(file)!.length} bytes · AGI 2.936`);
  }
});

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test.describe(`words at ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });

    /** Opens Words in a new Starter with a row for each single word in `add`, last in the list. */
    async function openWords(page: Page, add: readonly string[]): Promise<Locator> {
      await isolateStorage(page);
      await page.goto("/#create-adventure");
      await page.getByTestId("local-create-kind-starter").click();
      await page.getByRole("button", { name: "Start building", exact: true }).click();
      await waitForRoom(page, 1, { coldBoot: true });
      await workspaceUpdated(page);
      await page.evaluate(async (add) => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const words = JSON.parse(String(session.model.capture().read("words")!.content)) as [
          string,
          number,
        ][];
        const content = JSON.stringify([
          ...words,
          ...add.map((word, index) => [word, 800 + index]),
        ]);
        await session.submit({
          proposal: session.model.propose(session.model.capture(), "Test words", [
            { key: "words", content },
          ]),
          label: "Test words",
          origin: "words",
          author: "creator",
        });
        await session.flush();
      }, add);
      await workspaceUpdated(page);
      if (width === 390) await page.getByTestId("workspace-parts").click();
      await page.getByTestId("part-words").click();
      return page.getByTestId("workspace-words-editor");
    }

    test("a click on a word selects it, and removing it needs the × or Delete", async ({
      page,
    }) => {
      const editor = await openWords(page, ["u", "up"]);
      const boxes = () =>
        editor
          .locator(".meaning-row, .word-chip")
          .evaluateAll((all) =>
            all.map((element) => JSON.stringify(element.getBoundingClientRect())),
          );
      for (const text of ["u", "up"]) {
        const word = editor.getByText(text, { exact: true });
        await word.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        const before = await boxes();
        await word.hover();
        await expect(editor.getByRole("button", { name: `Remove ${text}`, exact: true })).toHaveCSS(
          "opacity",
          "1",
        );
        expect(await boxes(), `pointing at “${text}” moves nothing`).toEqual(before);
        // The middle of the word is the word itself, with no button over it.
        await word.click();
        await expect(word).toBeFocused();
        expect(await boxes()).toEqual(before);
        await page.screenshot({ path: test.info().outputPath(`word-${text}-${width}.png`) });
      }
      await page.keyboard.press("Delete");
      await expect(editor.getByText("up", { exact: true })).toHaveCount(0);
      await editor.getByRole("button", { name: "Remove u", exact: true }).click();
      await expect(editor.getByText("u", { exact: true })).toHaveCount(0);
      await expect(editor.getByText("look", { exact: true })).toBeVisible();
    });

    test("a refused word says why beside its field until the person types on", async ({ page }) => {
      const editor = await openWords(page, ["u", "up"]);
      const row = editor.locator('[data-word-group="801"]');
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      await row.getByRole("button", { name: "Add word", exact: true }).click();
      const field = row.getByRole("textbox");
      await field.fill("look");
      await field.press("Enter");
      const reason = editor.getByRole("alert");
      await expect(reason).toHaveText(
        "“look” already has a meaning. Choose Move to… to change it.",
      );
      await expect(reason).toBeInViewport({ ratio: 1 });
      const [at, below] = [(await field.boundingBox())!, (await reason.boundingBox())!];
      expect(Math.abs(below.y - at.y)).toBeLessThanOrEqual(at.height + 24);
      await page.screenshot({ path: test.info().outputPath(`word-refused-${width}.png`) });
      await field.pressSequentially("s");
      await expect(reason).toHaveCount(0);
      await field.press("Enter");
      await expect(row.getByText("looks", { exact: true })).toBeVisible();
    });
  });
