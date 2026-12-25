import { expect, test } from "./test.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildProjectZip } from "../src/archive/projectArchive.ts";
import { testProjectId } from "../test/identity.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  openCreateAdventure,
  openSavedGameDetails,
  savedGameCard,
  textHook,
  waitForRoom,
  workspaceSaved,
  workspaceUpdated,
} from "./engineProbe.ts";
import { openWorkspaceLogic, workspaceDocument } from "./workspaceShared.ts";

const label = "AI makes new rooms when the hero walks into one";
for (const width of [1440, 390]) {
  test(`room setting and quiet Game state ${width}${width === 1440 ? " @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-title").fill("Room setting");
    await page.getByTestId("local-create-kind-starter").click();
    await page.getByTestId("local-create-submit").click();
    await waitForRoom(page, 1);
    await workspaceUpdated(page);
    if (width === 390) await page.getByTestId("workspace-parts").click();
    await expect(page.getByTestId("parts-list")).toBeVisible();
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`parts-${width}.png`),
    });
    await expect(page.getByTestId("part-state")).toBeVisible();
    await page.getByTestId("part-state").click();
    const state = page.getByTestId("workspace-state");
    await expect(state).toBeVisible();
    const row = state.getByTestId("state-flag-204");
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("Changed:");
    await expect(row).not.toContainText("Read:");
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`state-${width}.png`),
    });
    await row.getByRole("button", { name: "Actions for chime_done", exact: true }).click();
    await page.getByRole("menuitem", { name: "Find references", exact: true }).click();
    const references = state.getByTestId("binding-details");
    await expect(references).toBeVisible();
    await expect(row).toBeFocused();
    await expect(
      references.getByRole("button", { name: /Changed · first_room · LOGIC 1/ }),
    ).toBeVisible();
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`state-details-${width}.png`),
    });
    await references.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByTestId("workspace-more").click();
    await page.getByRole("menuitem", { name: "Details…", exact: true }).click();
    const createDetails = page.getByTestId("workspace-game-details");
    await expect(createDetails).toBeVisible();
    await expect(createDetails.getByRole("switch", { name: label, exact: true })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`create-details-${width}.png`),
    });
    await createDetails.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByTestId("btn-exit").click();
    await openSavedGameDetails(savedGameCard(page, "Room setting"));
    const details = page
      .getByRole("dialog")
      .filter({ has: page.getByRole("heading", { name: "Room setting", exact: true }) });
    await expect(details).toBeVisible();
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`details-${width}.png`),
    });
    const setting = details.getByRole("switch", { name: label, exact: true });
    await expect(setting).toBeVisible();
    await expect(setting).toHaveAttribute("aria-checked", "false");
    await setting.click();
    await expect(setting).toBeEnabled();
    await expect(setting).toHaveAttribute("aria-checked", "true");
    await details.getByRole("button", { name: "Close", exact: true }).click();
    await page.reload();
    const reopened = await openSavedGameDetails(savedGameCard(page, "Room setting"));
    const persisted = reopened.getByRole("switch", { name: label, exact: true });
    await expect(persisted).toBeVisible();
    await expect(persisted).toHaveAttribute("aria-checked", "true");
    await persisted.click();
    await expect(persisted).toBeEnabled();
    await expect(persisted).toHaveAttribute("aria-checked", "false");
  });
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const) {
  test(`an imported project asks AI for no room until the player turns AI rooms on ${width}`, async ({
    page,
  }) => {
    const game = createContainer();
    const dictionary = new Map([["east", 10]]);
    for (const [num, source] of [
      [0, "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;"],
      [
        1,
        'if (isset(f5)) { display(4,2,"Room one."); accept.input(); } if (said("east")) { new.room(2); } return;',
      ],
    ] as const)
      game.putResource("logic", num, assembleLogic(source, { dictionary }).payload);
    game.putFile("WORDS.TOK", buildWordsTok([{ word: "east", id: 10 }]));
    const archive = await buildProjectZip({
      projectId: testProjectId("shared-world"),
      title: "Shared world",
      authoredAt: new Date(0).toISOString(),
      provider: "openai",
      model: "gpt-6-astra",
      roomGeneration: true,
      files: Object.fromEntries(game.files),
      words: [["east", 10]],
    });
    let requests = 0;
    await page.route("**/api/openai/**", (route) => {
      requests++;
      return route.fulfill({ status: 400, json: { error: { message: "Intercepted" } } });
    });
    // Saving a key asks the provider for its model list once.
    await page.route("**/api/openai/v1/models?*", (route) => route.fulfill({ json: {} }));
    await page.setViewportSize({ width, height });
    await isolateStorage(page);
    await page.goto("/");
    await configureAi(page, { provider: "openai", key: "test-placeholder" });
    await page.getByTestId("game-zip-input").setInputFiles({
      name: "shared-world.zip",
      mimeType: "application/zip",
      buffer: Buffer.from(archive),
    });
    const notice = page.getByTestId("game-import-ready");
    await expect(notice).toHaveText(
      "Shared world added to your library. AI rooms are off, so exits to rooms not built yet stop the game.",
    );
    const setting = page.getByRole("switch", { name: label, exact: true });
    await expect(setting).toHaveAttribute("aria-checked", "false");
    await setting.scrollIntoViewIfNeeded();
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`import-notice-${width}.png`),
    });
    const card = savedGameCard(page, "Shared world");
    await card.getByTestId("btn-resume-cached").click();
    await waitForRoom(page, 1);
    await page.getByTestId("input-line").fill("east");
    await page.getByTestId("input-line").press("Enter");
    // The game stops at the unbuilt room and says why.
    await expect(page.getByTestId("unbuilt-room-note")).toContainText("This room isn't built yet.");
    expect(requests, "playing the imported game asks AI for nothing").toBe(0);
    await page.getByTestId("btn-exit").click();

    await setting.click();
    await expect(setting).toHaveAttribute("aria-checked", "true");
    await expect(notice).toHaveText("Shared world added to your library.");
    await page.reload();
    await card.getByTestId("btn-resume-cached").click();
    await waitForRoom(page, 1);
    await page.getByTestId("input-line").fill("east");
    await page.getByTestId("input-line").press("Enter");
    await expect.poll(() => requests, "the player's own choice is kept").toBeGreaterThan(0);
  });
}

test("Create with AI edits room 2 while room 3 is unbuilt and seals its exits @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await openCreateAdventure(page);
  await page.getByTestId("template-mop-jockey").click();
  await page.getByTestId("local-create-title").fill("Growing rooms");
  await page.getByTestId("boot-game").click();
  await waitForRoom(page, 1);
  const input = page.getByTestId("input-line");
  await expect(input).toBeVisible();
  await input.focus();
  await page.keyboard.press("Enter");
  await input.fill("east");
  await input.press("Enter");
  await waitForRoom(page, 2);
  await input.focus();
  await page.keyboard.press("Enter");
  await openWorkspaceLogic(page, 2);
  await workspaceUpdated(page);
  const before = await page.evaluate(async () => {
    const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
    return monaco.editor
      .getEditors()
      .find((editor) => editor.getDomNode()?.closest('[data-testid="workspace-logic-editor"]'))
      ?.getValue();
  });
  expect(before).toContain("new.room(3)");
  await page.getByTestId("workspace-agent").click();
  const agent = page.getByTestId("workspace-agent-panel");
  await expect(agent).toBeVisible();
  await page.getByTestId("agent-message").fill("Add a welcome sign");
  await agent.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await page.getByTestId("agent-approve").click();
  await expect(page.getByTestId("agent-review")).toBeHidden();
  await workspaceSaved(page);
  expect(await workspaceDocument(page, "logic:2")).toContain("Welcome sign");
  expect(await workspaceDocument(page, "logic:2")).toContain("new.room(3)");
  await agent.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByTestId("workspace-more").click();
  await page.getByRole("menuitem", { name: "Details…", exact: true }).click();
  const details = page.getByTestId("workspace-game-details");
  await expect(details).toBeVisible();
  const setting = details.getByRole("switch", { name: label, exact: true });
  await expect(setting).toHaveAttribute("aria-checked", "true");
  await setting.click();
  await expect(setting).toBeEnabled();
  await expect(setting).toHaveAttribute("aria-checked", "false");
  await details.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("workspace-status-problems")).toBeVisible();
  await page.getByTestId("workspace-status-problems").click();
  const problems = page.getByTestId("workspace-problems");
  await expect(problems).toBeVisible();
  await expect(problems).toContainText("There is no LOGIC 3");
  await expect(problems).not.toContainText("target is unresolved");
  await page.getByTestId("workspace-more").click();
  await page.getByRole("menuitem", { name: "Details…", exact: true }).click();
  await expect(details).toBeVisible();
  await setting.click();
  await expect(setting).toBeEnabled();
  await expect(setting).toHaveAttribute("aria-checked", "true");
  await details.getByRole("button", { name: "Close", exact: true }).click();
  await expect(problems).toBeVisible();
  await expect(problems).toHaveText("Everything builds.");
  expect((await textHook(page)).room).toBe(2);
});
