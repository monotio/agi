import { DEADLINES } from "./deadlines.ts";
import { test, expect } from "./test.ts";
import {
  agentAsksFirst,
  isolateStorage,
  configureAi,
  textHook,
  openWorkspaceAgent,
  waitForGameInput,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import {
  openWorkspaceLogic,
  replaceWorkspaceDocument,
  workspaceDocument,
} from "./workspaceShared.ts";
import { providerReply } from "../../test/provider-stream.ts";
import type { Page } from "@playwright/test";

async function starter(page: Page) {
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await openWorkspaceAgent(page);
}

test("one Agent keeps the draft across Play, Create, resource selection and closing @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  const composer = panel.getByTestId("agent-message");
  await expect(composer).toBeVisible();
  await expect(composer).toHaveAttribute("placeholder", "Ask or describe a change…");
  await composer.fill("Keep this question while I inspect the game");
  await openWorkspaceLogic(page);
  await expect(panel).toBeVisible();
  await expect(composer).toHaveValue("Keep this question while I inspect the game");
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.getByTestId("menu-agent")).toHaveAttribute(
    "title",
    "Ask questions or get hints about this game.",
  );
  await expect(panel).toBeVisible();
  await expect(composer).toHaveAttribute("placeholder", "Ask about this game…");
  await expect(composer).toHaveValue("Keep this question while I inspect the game");
  await panel.getByTestId("agent-panel-close").click();
  await expect(panel).toBeHidden();
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(composer).toHaveValue("Keep this question while I inspect the game");
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect(page.getByTestId("workspace-agent")).toHaveAttribute(
    "title",
    /^Ask questions or describe changes to your game\. \((⌘I|Ctrl\+I)\)$/,
  );
  await expect(panel).toBeVisible();
  await expect(composer).toHaveValue("Keep this question while I inspect the game");
  await expect(panel.getByRole("heading", { name: "Agent", exact: true })).toBeVisible();
});

for (const open of [true, false]) {
  test(`Help enters Create with Agent ${open ? "already open" : "closed"} and retains its draft @webkit-desktop`, async ({
    page,
  }) => {
    await starter(page);
    const panel = page.getByTestId("workspace-agent-panel");
    const composer = panel.getByTestId("agent-message");
    await page.getByRole("radio", { name: "Play", exact: true }).click();
    await panel.getByTestId("agent-panel-close").click();
    await page.getByRole("button", { name: "Agent", exact: true }).click();
    await expect(composer).toHaveAttribute("placeholder", "Ask about this game…");
    await composer.fill("Keep this unfinished question through Help");
    if (!open) await panel.getByTestId("agent-panel-close").click();
    await page.getByTestId("help-menu").click();
    await page.getByTestId("btn-help-guide").click();
    const help = page.getByTestId("help-guide");
    await expect(help).toBeVisible();
    await help.getByTestId("help-section-creating").click();
    await help.getByTestId("help-action-remix").first().click();
    await expect(help).toBeHidden();
    await expect(page.getByRole("radio", { name: "Create", exact: true })).toBeChecked();
    await expect(panel).toBeVisible();
    await expect(composer).toHaveAttribute("placeholder", "Ask or describe a change…");
    await expect(composer).toHaveValue("Keep this unfinished question through Help");
    await expect(page.getByTestId("agent-review")).toHaveCount(0);
  });
}

for (const width of [1440, 390]) {
  test(`native review survives Apply and opens its earlier preview with the composer intact ${width} ${width === 390 ? "@phone" : "@webkit-desktop"}`, async ({
    page,
  }) => {
    // Two boots, an agent turn, Apply and a second review render: under the
    // parallel suite's load each step slows and the story needs the room of
    // the other long specs.
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await starter(page);
    const composer = page.getByTestId("agent-message");
    await composer.fill("Add a welcome sign");
    await page.getByTestId("agent-send").click();
    const result = page.getByTestId("agent-result-preview");
    await expect(result).toBeVisible({ timeout: DEADLINES.agent });
    // The first code diff loads Monaco: while a run's first tests start together, the dev server
    // answers its 300-odd module requests slowly, so it gets the shared lazy-editor
    // deadline.
    await expect(result.getByTestId("agent-code-diff")).toBeVisible({ timeout: DEADLINES.editor });
    await expect(result.getByTestId("agent-art-review")).toBeVisible();
    await result.getByRole("button", { name: "Back to chat", exact: true }).click();
    await composer.fill("My next question stays here");
    await page.getByTestId("agent-view-result").click();
    await expect(result).toBeVisible({ timeout: DEADLINES.agent });
    if (width === 390) expect((await result.boundingBox())!.width).toBe(390);
    await result.getByTestId("agent-approve").click();
    await expect(result).toBeHidden();
    await expect(composer).toHaveValue("My next question stays here");
    await expect(page.getByTestId("agent-view-result")).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo this", exact: true })).toBeEnabled();
    if (width === 390) await page.getByTestId("agent-panel-close").click();
    await page.getByRole("radio", { name: "Play", exact: true }).click();
    if (width === 390) await page.getByRole("button", { name: "Agent", exact: true }).click();
    await expect(page.getByRole("button", { name: "Undo this", exact: true })).toHaveCount(0);
    await page.getByTestId("agent-view-result").click();
    await expect(result.getByTestId("agent-code-diff")).toBeVisible({ timeout: DEADLINES.editor });
    await result.getByRole("button", { name: "Back to chat", exact: true }).click();
    if (width === 390) await page.getByTestId("agent-panel-close").click();
    await page.getByRole("radio", { name: "Create", exact: true }).click();
    if (width === 390) await openWorkspaceAgent(page);
    await expect(page.getByRole("button", { name: "Undo this", exact: true })).toBeEnabled();
    const boot = await workspaceDocument(page, "logic:0");
    if (width === 390) {
      await page.getByTestId("agent-panel-close").click();
      await page.getByTestId("workspace-parts").click();
    }
    await replaceWorkspaceDocument(page, "logic:0", `${boot}\n// Later human edit\n`);
    if (width === 390) await openWorkspaceAgent(page);
    await page.getByTestId("agent-view-result").click();
    await expect(result).toBeVisible({ timeout: DEADLINES.agent });
    await expect(result.getByTestId("agent-earlier-version")).toBeVisible();
    await expect(result.getByTestId("agent-code-diff")).not.toContainText("Later human edit");
    await expect(result.getByTestId("agent-approve")).toHaveCount(0);
    await expect(result.getByRole("button", { name: /^Open / }).first()).toBeVisible();
    await result.getByRole("button", { name: "Back to chat", exact: true }).click();
    await expect(composer).toHaveValue("My next question stays here");
  });
}

for (const size of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
]) {
  const phone = size.width === 390;
  test.describe(`${size.width}`, () => {
    test.use({ viewport: size, hasTouch: phone });
    test(`the message box stays under a change that waits for Apply, and hints name this computer's keys ${phone ? "@phone" : ""}`, async ({
      page,
    }) => {
      // The hints follow the computer, so this page always runs on a Windows one.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "platform", { get: () => "Win32" });
        Object.defineProperty(navigator, "userAgentData", { get: () => undefined });
      });
      await starter(page);
      await expect(page.getByTestId("workspace-agent")).toHaveAttribute(
        "title",
        `Ask questions or describe changes to your game.${phone ? "" : " (Ctrl+I)"}`,
      );
      const composer = page.getByTestId("agent-message");
      await composer.fill("Add a welcome sign");
      await page.getByTestId("agent-send").click();
      const result = page.getByTestId("agent-result-preview");
      await expect(result.getByTestId("agent-art-review")).toBeVisible({
        timeout: DEADLINES.agent,
      });
      for (const control of [
        page.getByTestId("agent-approve"),
        page.getByTestId("agent-reject"),
        composer,
        page.getByTestId("agent-send"),
      ])
        await expect(control).toBeInViewport({ ratio: 1 });
      const preview = (await result.boundingBox())!;
      const box = (await composer.boundingBox())!;
      expect(preview.y + preview.height).toBeLessThanOrEqual(box.y);
      const apply = page.getByTestId("agent-approve").locator("kbd");
      const send = page.locator(".agent-panel__composer kbd");
      if (phone) {
        await expect(apply).toBeHidden();
      } else await expect(apply).toHaveText("Ctrl+Enter");
      await page.screenshot({
        path: test.info().outputPath(`review-${size.width}.png`),
        animations: "disabled",
      });
      // A follow-up revises the change without leaving the preview first.
      await composer.fill("Add a welcome sign that answers look at sign");
      if (phone) await expect(send).toBeHidden();
      else await expect(send).toHaveText("Ctrl+Enter");
      await page.getByTestId("agent-send").click();
      await expect(page.getByTestId("agent-view-result")).toHaveCount(2, {
        timeout: DEADLINES.agent,
      });
    });
  });
}

test("an empty chat offers requests that fit the open game, and a finished one says that it waits for Apply", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  const examples = page.getByTestId("agent-examples").getByRole("button");
  await expect(examples).toHaveText([
    "Make it night in Meadow.",
    "Add a key to Meadow that the player can pick up.",
    "Give the hero a red hat.",
  ]);
  await page.screenshot({ path: test.info().outputPath("empty-1280.png") });
  // Play gives hints and leaves the game alone, so its examples only ask.
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(examples).toHaveText([
    "What can I do in Meadow?",
    "Where can I go from here?",
    "Give me a small hint.",
  ]);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  // An example waits in the message box: nothing is sent before the creator sends it.
  await examples.nth(1).click();
  const composer = page.getByTestId("agent-message");
  await expect(composer).toHaveValue("Add a key to Meadow that the player can pick up.");
  await expect(composer).toBeFocused();
  await expect(page.locator(".agent-panel__message")).toHaveCount(0);
  await examples.first().click();
  await expect(composer).toHaveValue("Make it night in Meadow.");
  // The creator's own words are never replaced by one.
  await composer.fill("Add a welcome sign");
  await expect(examples).toHaveCount(0);
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-result-preview")).toBeVisible({ timeout: DEADLINES.agent });
  await expect(examples).toHaveCount(0);
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await expect(page.getByTestId("agent-review-waiting")).toHaveText("Not applied yet");
  await page.screenshot({ path: test.info().outputPath("waiting-1280.png") });
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review-outcome")).toHaveText("Applied");
  await expect(page.getByTestId("agent-review-waiting")).toHaveCount(0);
});

test("a review says that its change waits, and the keyboard passes over the chat it covers", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  const composer = page.getByTestId("agent-message");
  const result = page.getByTestId("agent-result-preview");
  const conversation = page.getByTestId("agent-conversation");
  await composer.fill("Add a welcome sign");
  await page.getByTestId("agent-send").click();
  await expect(result.getByTestId("agent-review-waiting")).toHaveText("Not applied yet", {
    timeout: DEADLINES.agent,
  });
  await page.getByTestId("agent-approve").click();
  const undo = conversation.getByRole("button", { name: "Undo this", exact: true });
  await expect(undo).toBeVisible();
  await composer.fill("Answer look at sign");
  await page.getByTestId("agent-send").click();
  await expect(result).toBeVisible({ timeout: DEADLINES.agent });
  // The first change has its Undo this behind the review, where nobody can see it.
  const back = result.getByRole("button", { name: "Back to chat", exact: true });
  await back.focus();
  for (let press = 0; press < 6; press++) {
    await page.keyboard.press("Shift+Tab");
    await expect(conversation.locator(":focus")).toHaveCount(0);
  }
  await expect(undo).toHaveCount(0);
  // The words stay readable for a screen reader.
  await expect(conversation.getByRole("article")).toHaveText([
    /Add a welcome sign/,
    /Added a welcome sign/,
    /Answer look at sign/,
    /Added a welcome sign/,
  ]);
  await page.screenshot({
    path: test.info().outputPath("review-waits-1280.png"),
    animations: "disabled",
  });
  await back.click();
  await expect(undo).toBeVisible();
  await expect(conversation.getByTestId("agent-review-waiting")).toHaveText("Not applied yet");
});

test("a prepared proposal remains inspectable in Play and requires returning to Create to apply @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("agent-message").fill("Add a welcome sign");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await expect(page.getByTestId("agent-approve")).toHaveCount(0);
  await page.getByRole("button", { name: "Continue in Create", exact: true }).click();
  await expect(page.getByTestId("agent-approve")).toBeEnabled();
});

test("captured view opens a cel in the already-mounted native editor @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-view:0").click();
  const studio = page.getByTestId("view-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    await route.fulfill(
      providerReply("openai", {
        id: `native-${requests}`,
        output:
          requests === 1
            ? [
                {
                  type: "function_call",
                  name: "read_document",
                  call_id: "view",
                  arguments: JSON.stringify({ key: "view:0", offset: null, limit: null }),
                },
              ]
            : [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "The hero has four loops." }],
                },
              ],
      }),
    );
  });
  await page.getByTestId("agent-message").fill("Inspect the hero view");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-conversation")).toContainText("The hero has four loops.");
  const resource = page.getByTestId("agent-result").getByRole("button");
  await resource.click();
  const result = page.getByTestId("agent-result-preview");
  const view = result.getByTestId("agent-view-review");
  await expect(view.getByRole("button", { name: /^Loop \d/ })).toHaveCount(4);
  await expect(result.getByTestId("agent-earlier-version")).toHaveCount(0);
  await view.getByRole("button", { name: "Loop 2", exact: true }).click();
  await view.getByRole("button", { name: "Select cel 1", exact: true }).click();
  await view
    .getByRole("button", { name: "Open loop 2, cel 1 in the VIEW editor", exact: true })
    .click();
  await expect(result).toBeHidden();
  await expect(studio.getByRole("button", { name: "Loop 2, cel 1", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await resource.click();
  await view
    .getByRole("button", { name: "Open loop 0, cel 0 in the VIEW editor", exact: true })
    .click();
  await expect(studio.getByRole("button", { name: "Loop 0, cel 0", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("coordinated tests proposal has a native test review @webkit-desktop", async ({ page }) => {
  await starter(page);
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.route("**/api/openai/v1/responses", async (route) => {
    await route.fulfill(
      providerReply("openai", {
        id: "tests",
        output: [
          {
            type: "function_call",
            call_id: "write-tests",
            name: "write_game_tests",
            arguments: JSON.stringify({
              mode: "merge",
              names: null,
              tests: [
                {
                  name: "Starting score",
                  room: 1,
                  spawnX: null,
                  spawnY: null,
                  steps: [{ action: "wait", ticks: 1 }],
                  expect: { score: 0 },
                  cycleBudget: 100,
                },
              ],
            }),
          },
          {
            type: "function_call",
            call_id: "finish",
            name: "finish",
            arguments: '{"testReasons":null}',
          },
        ],
      }),
    );
  });
  await page.getByTestId("agent-message").fill("Add a starting score test");
  await page.getByTestId("agent-send").click();
  const tests = page.getByTestId("agent-result-preview").getByTestId("agent-tests-review");
  await expect(tests).toBeVisible({ timeout: DEADLINES.agent });
  await expect(tests.getByRole("row", { name: "Starting score 1 1", exact: true })).toBeVisible();
  await expect(page.getByTestId("agent-approve")).toBeEnabled();
});

test("unfinished captured LOGIC stays readable beside a valid captured view @webkit-desktop", async ({
  page,
}) => {
  await starter(page);
  const unfinished = '// Unfinished captured draft\nif (isset(new_room)) {\n  print("Still writing';
  await replaceWorkspaceDocument(page, "logic:1", unfinished, false);
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    await route.fulfill(
      providerReply("openai", {
        id: `unfinished-${requests}`,
        output:
          requests === 1
            ? [
                {
                  type: "function_call",
                  call_id: "draft",
                  name: "read_document",
                  arguments: JSON.stringify({ key: "logic:1", offset: null, limit: null }),
                },
                {
                  type: "function_call",
                  call_id: "view",
                  name: "read_document",
                  arguments: JSON.stringify({ key: "view:0", offset: null, limit: null }),
                },
              ]
            : [
                {
                  type: "message",
                  role: "assistant",
                  content: [
                    { type: "output_text", text: "The unfinished draft and hero are captured." },
                  ],
                },
              ],
      }),
    );
  });
  await page.getByTestId("agent-message").fill("Inspect my draft and the hero");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-conversation")).toContainText(
    "The unfinished draft and hero are captured.",
  );
  const buttons = page.getByTestId("agent-result").getByRole("button");
  await buttons.nth(0).click();
  const result = page.getByTestId("agent-result-preview");
  await expect(result.locator(".agent-source-preview")).toHaveText(unfinished);
  await expect(result.getByTestId("agent-preview-missing")).toHaveCount(0);
  await result.getByRole("button", { name: "Back to chat", exact: true }).click();
  await buttons.nth(1).click();
  await expect(
    result.getByTestId("agent-view-review").getByRole("button", { name: /^Loop \d/ }),
  ).toHaveCount(4);
  await expect(result.getByTestId("agent-view-review").getByRole("img").first()).toHaveAttribute(
    "src",
    /^data:image\/png;base64,/,
  );
});

test("native inspected LOGIC and test bytes render captured source and named tests @webkit-desktop", async ({
  page,
}) => {
  await starter(page);
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  let stage = "write";
  let requests = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    requests++;
    const output =
      stage === "write"
        ? [
            {
              type: "function_call",
              call_id: "write-tests",
              name: "write_game_tests",
              arguments: JSON.stringify({
                mode: "merge",
                names: null,
                tests: [
                  {
                    name: "Starting score",
                    room: 1,
                    spawnX: null,
                    spawnY: null,
                    steps: [{ action: "wait", ticks: 1 }],
                    expect: { score: 0 },
                    cycleBudget: 100,
                  },
                ],
              }),
            },
            {
              type: "function_call",
              call_id: "finish",
              name: "finish",
              arguments: '{"testReasons":null}',
            },
          ]
        : requests === 1
          ? [
              {
                type: "function_call",
                call_id: "logic",
                name: "read_logic",
                arguments: JSON.stringify({ num: 1, offset: null, limit: null }),
              },
              {
                type: "function_call",
                call_id: "tests",
                name: "read_game_tests",
                arguments: '{"names":null,"offset":null}',
              },
            ]
          : [
              {
                type: "message",
                role: "assistant",
                content: [
                  { type: "output_text", text: "The admitted logic and test are captured." },
                ],
              },
            ];
    await route.fulfill(providerReply("openai", { id: `bytes-${stage}-${requests}`, output }));
  });
  await page.getByTestId("agent-message").fill("Add a starting score test");
  await page.getByTestId("agent-send").click();
  await page.getByTestId("agent-approve").click();
  stage = "read";
  requests = 0;
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await page.getByTestId("agent-message").fill("Inspect admitted logic and tests");
  await page.getByTestId("agent-send").click();
  await expect(page.getByTestId("agent-conversation")).toContainText(
    "The admitted logic and test are captured.",
  );
  const buttons = page.getByTestId("agent-result").last().getByRole("button");
  await buttons.nth(0).click();
  const result = page.getByTestId("agent-result-preview");
  await expect(result.locator(".agent-source-preview")).toContainText(
    "You stand in a sunny clearing.",
  );
  await result.getByRole("button", { name: "Back to chat", exact: true }).click();
  await buttons.nth(1).click();
  await expect(
    result
      .getByTestId("agent-tests-review")
      .getByRole("row", { name: "Starting score 1 1", exact: true }),
  ).toBeVisible();
});

test("first Agent save failure keeps its owner, draft and retry available @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
  await workspaceSaved(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "projects" && (args[0] as { chats?: unknown }).chats)
        throw new DOMException("Injected first conversation quota failure", "QuotaExceededError");
      return put.apply(this, args);
    };
    Object.assign(window, {
      allowConversationWrites: () => {
        IDBObjectStore.prototype.put = put;
      },
    });
  });
  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  const retry = panel.getByTestId("agent-retry-save");
  const composer = panel.getByTestId("agent-message");
  await expect(retry).toBeVisible();
  await expect(composer).toBeEnabled();
  await composer.fill("Keep this unsent question after the storage failure");
  const details = panel
    .locator("details")
    .filter({ has: page.getByText("Details", { exact: true }) });
  await details.locator("summary").click();
  await expect(details).toContainText("Could not save. Retry");
  await panel.getByTestId("agent-panel-close").click();
  await openWorkspaceAgent(page);
  await expect(retry).toBeVisible();
  await expect(composer).toHaveValue("Keep this unsent question after the storage failure");
  await page.evaluate(() =>
    (window as unknown as { allowConversationWrites(): void }).allowConversationWrites(),
  );
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(composer).toHaveValue("Keep this unsent question after the storage failure");
  await workspaceSaved(page);
  await page.reload();
  await openWorkspaceAgent(page);
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await expect(page.getByTestId("agent-retry-save")).toHaveCount(0);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await expect(page.getByRole("button", { name: "Untitled chat", exact: true })).toHaveCount(1);
});

// An open Agent pauses Play, never Create, however it opened: a panel carried
// into Play pauses the game as opening it there does, so the bar never shows a
// running game whose keyboard the panel holds, and Create's game keeps running
// beside it so applied changes show.
test("an open Agent pauses Play, never Create, until it closes @phone", async ({ page }) => {
  await starter(page);
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel).toBeVisible();
  expect((await textHook(page)).paused).toBe(false);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(panel.getByTestId("agent-message")).toHaveAttribute(
    "placeholder",
    "Ask about this game…",
  );
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  await expect(page.getByRole("textbox", { name: "Game command", exact: true })).toBeDisabled();
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect(page).toHaveURL(/#create\//);
  await expect(panel).toBeVisible();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).paused).toBe(true);
  // The bar says what the game is doing: Resume closes the Agent and plays on.
  const resume = page.getByTestId("btn-transport-resume");
  await expect(resume).toHaveAccessibleName("Resume");
  await resume.click();
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await textHook(page)).paused).toBe(false);
  await waitForGameInput(page);
});

test("a review shows a whole change and the whole request, and a long change scrolls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await starter(page);
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  const source = await workspaceDocument(page, "logic:1");
  let lines = 0;
  await page.route("**/api/openai/v1/responses", async (route) => {
    const added = Array.from({ length: lines }, (_, line) => `// Added line ${line + 1}\n`);
    await route.fulfill(
      providerReply("openai", {
        id: `review-${lines}`,
        output: [
          {
            type: "function_call",
            name: "write_logic",
            call_id: "write",
            arguments: JSON.stringify({ room: 1, source: `${source}\n${added.join("")}` }),
          },
          {
            type: "function_call",
            name: "finish",
            call_id: "finish",
            arguments: '{"testReasons":null}',
          },
        ],
      }),
    );
  });
  const request =
    "Start the hero further left, answer open cottage and listen tree, and say Oh dear when he dies.";
  const result = page.getByTestId("agent-result-preview");
  const diff = result.getByTestId("agent-code-diff");
  lines = 9;
  await page.getByTestId("agent-message").fill(`${request} Then ring the bell.`);
  await page.getByTestId("agent-send").click();
  await expect(result.getByRole("heading", { name: request, exact: true })).toBeVisible({
    timeout: DEADLINES.agent,
  });
  await expect(diff.getByText(/Added\sline\s1$/)).toBeInViewport({
    timeout: DEADLINES.editor,
  });
  await expect(diff.getByText(/Added\sline\s9$/)).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("review-whole.png") });
  await result.getByRole("button", { name: "Back to chat", exact: true }).click();
  await expect(page.locator(".agent-panel__message").last()).toContainText(request);
  lines = 60;
  await page.getByTestId("agent-message").fill("Add many lines");
  await page.getByTestId("agent-send").click();
  await expect(result.getByRole("heading", { name: "Add many lines", exact: true })).toBeVisible({
    timeout: DEADLINES.agent,
  });
  await expect(diff.getByText(/Added\sline\s10$/)).toBeInViewport();
  await expect(diff.getByText(/Added\sline\s60$/)).toHaveCount(0);
  expect((await diff.boundingBox())!.height).toBeLessThan(720 / 2);
});
