import type { Page } from "@playwright/test";
import {
  configureAi,
  editFromCard,
  gameHint,
  isolateStorage,
  openWorkspaceAgent,
  refuseDraftWrites,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { DEADLINES } from "./deadlines.ts";
import { expect, reviewShot, test } from "./test.ts";
import { openParts, workspaceDocument } from "./workspaceShared.ts";

/**
 * The browser's Back in an open game goes Home once, saved as the arrow in the top bar saves it,
 * and Forward opens the game again. Each test begins on a blank page, so the Back after Home shows
 * that no invisible step was left.
 */

const phase = (page: Page) => page.evaluate(() => window.__AGI_STATE__?.phase);

async function home(page: Page): Promise<void> {
  // Home's cards can still be on the page while a game loads.
  await expect.poll(() => phase(page)).toBe("idle");
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect(page.getByTestId("create-adventure-disclosure")).not.toHaveAttribute("open");
  await expect.poll(() => new URL(page.url()).hash).toBe("");
}

/** Forward from Home, which the browser reaches a moment after it shows. */
async function forward(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => (history.state as { stepsAdded: number }).stepsAdded))
    .toBe(0);
  await page.goForward();
}

async function leavesTheSite(page: Page): Promise<void> {
  await page.goBack();
  // The app's own step Home can still be landing, so read where the browser ends.
  await expect.poll(() => page.url()).toBe("about:blank");
}

const mode = (page: Page, name: "Play" | "Create") =>
  page.getByRole("radio", { name, exact: true });
const notes = (page: Page) => page.getByLabel("Game notes", { exact: true });

async function openNotes(page: Page): Promise<void> {
  await openParts(page);
  await page.getByTestId("part-notes").click();
}

async function newGame(page: Page, title: string): Promise<string> {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill(title);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page).toHaveURL(/#create\/local-/);
  await workspaceSaved(page);
  return new URL(page.url()).hash;
}

/** The tutorial from Home, with a saved position. */
async function playTutorial(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page).toHaveURL(/#play\//);
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);
}

for (const [width, height, tag] of [
  [1280, 720, "@webkit-desktop"],
  [390, 844, "@phone"],
] as const) {
  test(`Back in a new game goes Home once with the last edit saved at ${width} ${tag}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const address = await newGame(page, "Back saves");
    await openNotes(page);
    await notes(page).fill("written just before Back");
    await page.goBack();
    await home(page);
    await expect(savedGameCard(page, "Back saves")).toBeVisible();
    await reviewShot(page, `back-new-game-home-${width}`);
    await forward(page);
    await expect(page.getByRole("heading", { name: "Back saves", level: 1 })).toBeVisible();
    await expect(mode(page, "Create")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => new URL(page.url()).hash).toBe(address);
    await openNotes(page);
    await expect(notes(page)).toHaveValue("written just before Back");
    await page.goBack();
    await home(page);
    await leavesTheSite(page);
  });

  test(`Back in the tutorial goes Home once and Forward plays on at ${width} ${tag}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await playTutorial(page);
    const address = new URL(page.url()).hash;
    await page.goBack();
    await home(page);
    await reviewShot(page, `back-tutorial-home-${width}`);
    await forward(page);
    await waitForRoom(page, 1, { coldBoot: true });
    await expect(await gameHint(page, "resume-caption")).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe(address);
    await page.goBack();
    await home(page);
    // Opened in Create from its card, the tutorial has no Play step before it.
    await editFromCard(page, savedGameCard(page, "Adventure Department"));
    await expect(mode(page, "Create")).toHaveAttribute("aria-checked", "true");
    await expect(page).toHaveURL(/#create\//);
    await page.goBack();
    await home(page);
    await leavesTheSite(page);
  });
}

test("Back goes from Create to Play and then Home, also after a reload @webkit-desktop", async ({
  page,
}) => {
  await playTutorial(page);
  await mode(page, "Create").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page).toHaveURL(/#create\//);
  await page.goBack();
  await expect(mode(page, "Play")).toHaveAttribute("aria-checked", "true");
  await waitForAutosaveAfter(page, 0);
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await page.goBack();
  await home(page);
  // Home was reloaded too: Forward still knows the game.
  await page.reload();
  await expect(savedGameCard(page, "Adventure Department")).toBeVisible();
  await forward(page);
  await expect(page).toHaveURL(/#play\//);
  await waitForRoom(page, 1, { coldBoot: true });
  await page.goBack();
  await home(page);
  await leavesTheSite(page);
});

test("a reload while Create still opens adds no step to the history @webkit-desktop", async ({
  page,
}) => {
  await playTutorial(page);
  // Safari stops this file as the page goes, so Create fails to open in the page that is leaving.
  const fetching = Promise.withResolvers<void>();
  await page.route("**/worker/projectAdmission.ts*", () => fetching.resolve(), { times: 1 });
  await mode(page, "Create").click();
  await fetching.promise;
  await page.reload();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page).toHaveURL(/#create\//);
  await expect(mode(page, "Create")).toHaveAttribute("aria-checked", "true");
  await page.goBack();
  await expect(page).toHaveURL(/#play\//);
  await expect(mode(page, "Play")).toHaveAttribute("aria-checked", "true");
  await page.goBack();
  await home(page);
  await leavesTheSite(page);
});

test("the address follows the game again after a reload that was cancelled", async ({ page }) => {
  await playTutorial(page);
  const asked = page.waitForEvent("dialog");
  await page.evaluate(() => {
    window.addEventListener("beforeunload", (event) => event.preventDefault(), { once: true });
    setTimeout(() => location.reload());
  });
  const question = await asked;
  expect(question.type()).toBe("beforeunload");
  await question.dismiss();
  await mode(page, "Create").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect(page).toHaveURL(/#create\//);
  await page.goBack();
  await expect(page).toHaveURL(/#play\//);
  await page.goBack();
  await home(page);
  await leavesTheSite(page);
});

/** Hold a game while it loads. The first function waits for that, the second lets the game run. */
async function holdLoading(page: Page) {
  const gate = Promise.withResolvers<void>();
  await page.route("**/engine.worker.ts*", async (route) => {
    await gate.promise;
    await route.continue();
  });
  return {
    loading: () => expect.poll(() => phase(page), { timeout: DEADLINES.project }).toBe("loading"),
    release: () => gate.resolve(),
  };
}

test("Back while the game loads after a reload goes Home @webkit-desktop", async ({ page }) => {
  await playTutorial(page);
  const game = await holdLoading(page);
  await page.reload();
  await game.loading();
  await page.goBack();
  game.release();
  await home(page);
  await leavesTheSite(page);
});

test("Back while the game loads goes from Create to Play @webkit-desktop", async ({ page }) => {
  await playTutorial(page);
  await mode(page, "Create").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  const game = await holdLoading(page);
  await page.reload();
  await game.loading();
  await page.goBack();
  game.release();
  await expect(mode(page, "Play")).toHaveAttribute("aria-checked", "true");
  await expect(page).toHaveURL(/#play\//);
  await page.goBack();
  await home(page);
  await leavesTheSite(page);
});

test("Back right after Forward goes Home again @webkit-desktop", async ({ page }) => {
  await playTutorial(page);
  await page.goBack();
  await home(page);
  const game = await holdLoading(page);
  await forward(page);
  await game.loading();
  await page.goBack();
  game.release();
  await home(page);
  await leavesTheSite(page);
});

test("Back at once after Forward goes Home again @webkit-desktop", async ({ page }) => {
  await playTutorial(page);
  await page.goBack();
  await home(page);
  const game = await holdLoading(page);
  // Pressed from the page, Back comes while the game's saved position is still being read.
  await page.evaluate(() => {
    addEventListener("popstate", () => history.back(), { once: true });
    history.forward();
  });
  await game.loading();
  await expect.poll(() => new URL(page.url()).hash).toBe("");
  game.release();
  await home(page);
  await leavesTheSite(page);
});

test("a game opened from a link is the first page: Back leaves the site and keeps the work @webkit-desktop", async ({
  page,
}) => {
  const address = await newGame(page, "Linked game");
  await page.getByTestId("btn-exit").click();
  await home(page);
  await leavesTheSite(page);

  await page.goto(`/${address}`);
  await openNotes(page);
  await notes(page).fill("written in the linked game");
  await workspaceSaved(page);
  await leavesTheSite(page);
  await page.goForward();
  await openNotes(page);
  await expect(notes(page)).toHaveValue("written in the linked game");

  // The arrow still goes Home, over the step to Play too, and leaves nothing behind.
  await mode(page, "Play").click();
  await expect(page).toHaveURL(/#play\//);
  await page.getByTestId("btn-exit").click();
  await home(page);
  await leavesTheSite(page);
});

test("a game's address pasted at Home opens the game, and Back returns Home", async ({ page }) => {
  const address = await newGame(page, "Pasted address");
  await page.getByTestId("btn-exit").click();
  await home(page);
  await page.evaluate((hash) => {
    location.hash = hash;
  }, address);
  await expect(page.getByRole("heading", { name: "Pasted address", level: 1 })).toBeVisible();
  await expect(mode(page, "Create")).toHaveAttribute("aria-checked", "true");
  await page.goBack();
  await home(page);
});

test("the arrow leaves no step behind for Back", async ({ page }) => {
  await playTutorial(page);
  await mode(page, "Create").click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await page.getByTestId("btn-exit").click();
  await home(page);
  await leavesTheSite(page);
});

test("the address stops naming the game as Home shows, so a reload stays there @webkit-desktop @phone", async ({
  page,
}) => {
  await playTutorial(page);
  const reloaded = page.waitForEvent("load");
  await page.evaluate(() => {
    new MutationObserver((_, watching) => {
      if (!document.querySelector('[data-testid="saved-game-gallery"]')) return;
      watching.disconnect();
      sessionStorage.setItem("address as Home shows", location.hash);
      location.reload();
    }).observe(document.body, { subtree: true, childList: true });
  });
  await page.getByTestId("btn-exit").click();
  await reloaded;
  expect(await page.evaluate(() => sessionStorage.getItem("address as Home shows"))).toBe("");
  await expect(savedGameCard(page, "Adventure Department")).toBeVisible();
  await home(page);
});

test("a dialog about the game closes when Back leaves the game", async ({ page }) => {
  await playTutorial(page);
  await page.getByTestId("settings-menu").click();
  await page.getByTestId("btn-download-game").click();
  await expect(page.getByTestId("settings-download-dialog")).toBeVisible();
  await page.goBack();
  await home(page);
  await expect(page.getByTestId("settings-download-dialog")).toBeHidden();
});

test("a dialog stays open when Back cannot leave the game", async ({ page }) => {
  const address = await newGame(page, "Back refused");
  await openNotes(page);
  await refuseDraftWrites(page, "Injected note draft write failure");
  await notes(page).fill("kept after refusal");
  await page.getByTestId("settings-menu").click();
  await page.getByTestId("btn-download-game").click();
  const dialog = page.getByTestId("settings-download-dialog");
  await expect(dialog).toBeVisible();
  await page.goBack();
  const refusal = page.getByTestId("eject-refusal");
  await expect(refusal).toContainText("Injected note draft write failure");
  await expect.poll(() => new URL(page.url()).hash).toBe(address);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(refusal).toBeVisible();
  await expect(notes(page)).toHaveValue("kept after refusal");
});

test("Back saves the name that is still being typed @webkit-desktop", async ({ page }) => {
  const address = await newGame(page, "Typed names");
  await page.getByTestId("part-inventory").click();
  const table = page.getByTestId("workspace-table-editor");
  await table.getByRole("button", { name: "Add object", exact: true }).click();
  await workspaceSaved(page);
  const object = table.locator("tbody tr").first().getByRole("textbox");
  await object.fill("golden key");
  await expect(object).toBeFocused();
  await page.goBack();
  await home(page);
  await forward(page);
  await expect.poll(() => new URL(page.url()).hash).toBe(address);
  await workspaceSaved(page);
  // The project opens first, and its saved edits come back into it.
  await expect.poll(() => workspaceDocument(page, "inventory")).toContain('"golden key"');

  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const room = page.getByTestId("room-rename-input");
  await room.fill("Harbour");
  await expect(room).toBeFocused();
  await page.goBack();
  await home(page);
  await forward(page);
  await expect.poll(() => new URL(page.url()).hash).toBe(address);
  await workspaceSaved(page);
  await expect(page.getByTestId("parts-list")).toContainText("Harbour");
});

test("Back keeps a game open whose last edit could not be saved", async ({ page }) => {
  const address = await newGame(page, "Back refused");
  await openNotes(page);
  await refuseDraftWrites(page, "Injected note draft write failure");
  await notes(page).fill("kept after refusal");
  for (let press = 0; press < 2; press++) {
    await page.goBack();
    await expect(page.getByTestId("eject-refusal")).toContainText(
      "Injected note draft write failure",
    );
    await expect.poll(() => new URL(page.url()).hash).toBe(address);
    await expect(notes(page)).toHaveValue("kept after refusal");
  }
});

test("Back pauses a working Agent, and its request waits with Continue", async ({ page }) => {
  let requests = 0;
  // The answer never comes, so the Agent works until it is paused.
  await page.route("**/api/openai/v1/responses", () => {
    requests++;
  });
  await newGame(page, "Back while working");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await openWorkspaceAgent(page);
  await page.getByTestId("agent-message").fill("Tell me about this game");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-stop")).toBeVisible();
  await expect.poll(() => requests).toBe(1);
  await page.goBack();
  await home(page);
  await forward(page);
  await expect(mode(page, "Create")).toHaveAttribute("aria-checked", "true");
  await openWorkspaceAgent(page);
  const panel = page.getByTestId("workspace-agent-panel");
  await expect(panel).toContainText("Tell me about this game");
  await expect(page.getByTestId("agent-continue")).toBeVisible();
  await expect(page.getByTestId("agent-stop")).toHaveCount(0);
  expect(requests).toBe(1);
});
