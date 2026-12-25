import { readFile } from "node:fs/promises";
import { expect, reviewShot, test } from "./test.ts";
import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { testProjectId } from "../test/identity.ts";
import {
  cacheGame,
  isolateStorage,
  observe,
  openGameDownload,
  openGameOptions,
  openLibraryActions,
  openPlayMore,
  openSavedGameDetails,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  waitForRoom,
} from "./engineProbe.ts";

test.use({ keepDetectedProfileOption: false });

/**
 * The game card's play split button and ⋯ menu (S6). The primary button
 * plays or resumes; a ▾ "More ways to play" menu appears only when the game
 * offers another way to play (Start over with a saved game, Watch
 * walkthrough with a recording). The ⋯ menu is flat: Edit in Create (on the
 * card itself for a person's own game), Rename…, Make a copy, then Download…
 * and Details…, then Remove game….
 */

const ACTION_ITEMS = [
  "Edit in Create",
  "Rename…",
  "Make a copy",
  "Download…",
  "Details…",
  "Remove game…",
];
/** Edit stands on the card of a person's own game. */
const OWN_ACTION_ITEMS = ACTION_ITEMS.slice(1);

/** A minimal owned game: no walkthrough recording, no catalog identity. */
async function seedOwnedGame(
  page: Page,
  key: string,
  title: string,
  imported = true,
  colour = 1,
): Promise<void> {
  const game = createContainer();
  game.putResource("picture", 1, new Uint8Array([0xf0, colour, 0xf8, 0, 0, 0xff]));
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {set(f200);assignn(v0,1);assignn(v51,1);
        load.pic(v51);draw.pic(v51);show.pic();display(2,2,"A quiet start.");}
      accept.input();
      return;`,
      { dictionary: new Map() },
    ).payload,
  );
  await cacheGame(page, {
    projectId: testProjectId(key),
    title,
    provider: "stub",
    model: "offline-stub",
    imported,
    files: { ...Object.fromEntries(game.files), "WORDS.TOK": new Uint8Array(52) },
    words: [],
  });
  await page.reload();
}

/** Play the tutorial far enough to own a saved game, then leave it. */
async function playTutorialOnce(page: Page): Promise<void> {
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await page.getByTestId("btn-exit").click();
}

test.beforeEach(async ({ page }) => {
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
});

test("an owned game without progress has one Play button and the flat ⋯ menu", async ({ page }) => {
  await seedOwnedGame(page, "menu-owned", "Menu owned");
  const card = savedGameCard(page, "Menu owned");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("btn-resume-cached")).toHaveText("Play");
  // Nothing else to do with this game: the split button has no ▾ half.
  await expect(card.getByRole("button", { name: "More ways to play" })).toHaveCount(0);

  await openLibraryActions(page, card);
  const menu = page.getByRole("menu", { name: "Game actions", exact: true });
  await expect(menu.getByRole("menuitem").first()).toBeVisible();
  await expect(menu.getByRole("separator")).toHaveCount(2);
  expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(ACTION_ITEMS);
  // Retired entries: the SOUND twin, the walkthrough, Start over and the two
  // controls that moved into Details….
  await expect(menu.getByTestId("edit-library-game-sound")).toHaveCount(0);
  await expect(menu.getByTestId("run-walkthrough")).toHaveCount(0);
  await expect(menu.getByTestId("start-library-game-over")).toHaveCount(0);
  await expect(menu.getByTestId("interpreter-profile-menu-item")).toHaveCount(0);
  await expect(menu.getByTestId("check-library-game")).toHaveCount(0);

  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Remove game…", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(menu.getByRole("menuitem", { name: "Edit in Create", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(card.getByRole("button", { name: "Game actions", exact: true })).toBeFocused();

  // Edit in Create opens the game in Create.
  await openLibraryActions(page, card);
  await menu.getByTestId("edit-library-game").click();
  await expect(page.getByRole("radio", { name: "Create", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const parts = page.getByTestId("parts-list");
  if (page.viewportSize()!.width <= 600 && !(await parts.isVisible()))
    await page.getByTestId("workspace-parts").click();
  await expect(parts).toBeVisible();
});

test("a person's own game shows its first room and Edit, which opens Create", async ({ page }) => {
  await seedOwnedGame(page, "own-edit", "Own edit", false);
  const card = savedGameCard(page, "Own edit");
  await expect(card).toContainText("Yours");
  const picture = card.getByRole("img", { name: "Own edit, first room", exact: true });
  await expect(picture).toBeVisible();
  const colours = await picture.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const seen = new Set<string>();
    for (let at = 0; at < data.length; at += 4) seen.add(data.slice(at, at + 3).join());
    return [...seen];
  });
  expect(colours, "blue is the room's own fill").toContain("0,0,170");

  // Edit stands on the card, so the ⋯ menu does not repeat it.
  await openLibraryActions(page, card);
  expect(
    await page
      .getByRole("menu", { name: "Game actions", exact: true })
      .getByRole("menuitem")
      .allInnerTexts(),
  ).toEqual(OWN_ACTION_ITEMS);
  await page.keyboard.press("Escape");

  // Saved progress adds the ▾ half; every control still sits inside the card on a phone.
  await card.getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("input-line")).toBeVisible();
  await waitForAutosaveAfter(page, 0);
  await page.getByTestId("btn-exit").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card.getByTestId("btn-resume-cached")).toHaveText("Resume");
  await expect(card.getByRole("button", { name: "More ways to play", exact: true })).toBeVisible();
  const overflow = await card.evaluate((element) => {
    const edge = element.getBoundingClientRect();
    return [...element.querySelectorAll("button")]
      .filter((button) => button.checkVisibility())
      .filter((button) => {
        const box = button.getBoundingClientRect();
        return (
          box.left < edge.left || box.right > edge.right || button.scrollWidth > button.clientWidth
        );
      })
      .map((button) => button.textContent?.trim());
  });
  expect(overflow).toEqual([]);

  await expect(
    page.getByTestId("catalog-adventure-department").getByTestId("edit-own-game"),
    "the tutorial is not the person's own game",
  ).toHaveCount(0);
  await card.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Create", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("a game with saved progress offers Start over under More ways to play", async ({ page }) => {
  await seedOwnedGame(page, "menu-progress", "Menu progress");
  const card = savedGameCard(page, "Menu progress");
  await card.getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("input-line")).toBeVisible();
  // The room draws on the first cycle; the autosave lands on the next tick.
  await waitForAutosaveAfter(page, 0);
  await page.getByTestId("btn-exit").click();

  await expect(card.getByTestId("btn-resume-cached")).toHaveText("Resume");
  const more = await openPlayMore(page, card);
  await expect(more.getByRole("menuitem").first()).toBeVisible();
  expect(await more.getByRole("menuitem").allInnerTexts()).toEqual(["Resume", "Start over"]);
  await page.keyboard.press("Escape");
  await expect(card.getByRole("button", { name: "More ways to play", exact: true })).toBeFocused();

  await openPlayMore(page, card);
  await more.getByTestId("start-library-game-over").click();
  await expect(page.getByTestId("input-line")).toBeVisible();
});

test("the tutorial's saved card offers Resume, Start over and Watch walkthrough", async ({
  page,
}) => {
  await playTutorialOnce(page);
  const card = savedGameCard(page, "Adventure Department");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("catalog-play-adventure-department")).toHaveText("Resume");

  const more = await openPlayMore(page, card);
  await expect(more.getByRole("menuitem").first()).toBeVisible();
  expect(await more.getByRole("menuitem").allInnerTexts()).toEqual([
    "Resume",
    "Start over",
    "Watch walkthrough",
  ]);
  await page.keyboard.press("Escape");

  await openLibraryActions(page, card);
  const menu = page.getByRole("menu", { name: "Game actions", exact: true });
  await expect(menu.getByRole("menuitem").first()).toBeVisible();
  expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(ACTION_ITEMS);
  await page.keyboard.press("Escape");
});

test("a remix keeps the walkthrough offer and the flat ⋯ menu", async ({ page }) => {
  await playTutorialOnce(page);
  const card = savedGameCard(page, "Adventure Department");
  await openLibraryActions(page, card);
  await page.getByTestId("copy-library-game").click();
  const remix = savedGameCard(page, "Adventure Department Remix");
  await expect(remix).toBeVisible();
  await expect(remix.getByTestId("btn-resume-cached")).toHaveText("Play");

  // The copy was never played here, so the ▾ offers Play and the recording.
  const more = await openPlayMore(page, remix);
  await expect(more.getByRole("menuitem").first()).toBeVisible();
  expect(await more.getByRole("menuitem").allInnerTexts()).toEqual(["Play", "Watch walkthrough"]);
  await page.keyboard.press("Escape");

  await openLibraryActions(page, remix);
  const menu = page.getByRole("menu", { name: "Game actions", exact: true });
  await expect(menu.getByRole("menuitem").first()).toBeVisible();
  expect(await menu.getByRole("menuitem").allInnerTexts()).toEqual(OWN_ACTION_ITEMS);
  await page.keyboard.press("Escape");
});

test("Details checks an opening and changes the interpreter", async ({ page }) => {
  await seedOwnedGame(page, "menu-details", "Menu details");
  const owned = savedGameCard(page, "Menu details");
  await expect(owned).toBeVisible();
  // A copy of a game that was never checked needs its opening checked.
  await openLibraryActions(page, owned);
  await page.getByTestId("copy-library-game").click();
  const remix = savedGameCard(page, "Menu details Remix");
  await expect(remix).toBeVisible();

  // Details holds the rare controls: the interpreter with Change…, and the
  // opening check the copy still needs.
  const details = await openSavedGameDetails(remix);
  await expect(details).toBeVisible();
  await expect(details).toContainText("Interpreter");
  await expect(details).toContainText("Not checked yet");
  const change = details.getByTestId("interpreter-profile-menu-item");
  await expect(change).toBeVisible();
  await change.click();
  const picker = page.getByTestId("profile-picker-dialog");
  await expect(picker).toBeVisible();
  await expect(details).toBeHidden();
  await page.getByTestId("profile-picker-keep").click();
  await expect(picker).toBeHidden();
  await expect(remix.getByRole("button", { name: "Game actions", exact: true })).toBeFocused();

  const reopened = await openSavedGameDetails(remix);
  const check = reopened.getByTestId("check-library-game");
  await expect(check).toBeVisible();
  await check.click();
  await expect(check).toBeHidden();
  await expect(reopened).not.toContainText("Not checked yet");
  await page.keyboard.press("Escape");
});

test("Download… offers the project file, the playable game and the source files", async ({
  page,
}) => {
  await seedOwnedGame(page, "menu-download", "Menu download");
  const card = savedGameCard(page, "Menu download");
  await expect(card).toBeVisible();

  const dialog = await openGameDownload(page, card);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-label", "Download");
  await expect(dialog).toContainText("Menu download");
  const projectButton = dialog.getByTestId("download-library-game");
  const gameButton = dialog.getByTestId("export-library-game");
  await expect(projectButton).toBeVisible();
  await expect(projectButton).toContainText("Project file");
  await expect(projectButton).toContainText(
    "Private backup with your drafts, saves, chats and history.",
  );
  await expect(gameButton).toBeVisible();
  await expect(gameButton).toContainText("Playable game");
  await expect(gameButton).toContainText(
    "Share this one. Standard Sierra AGI files from your last update, for a Sierra interpreter or modern engine.",
  );

  const projectPending = page.waitForEvent("download");
  await projectButton.click();
  const projectDownload = await projectPending;
  expect(projectDownload.suggestedFilename()).toBe("Menu download-project.zip");
  await expect(dialog).toBeHidden();
  const projectPath = test.info().outputPath("menu-download-project.zip");
  await projectDownload.saveAs(projectPath);
  const projectArchive = await readGameZip(new Uint8Array(await readFile(projectPath)));
  expect(projectArchive.project).toBeDefined();

  const reopened = await openGameDownload(page, card);
  const gamePending = page.waitForEvent("download");
  await reopened.getByTestId("export-library-game").click();
  const gameDownload = await gamePending;
  expect(gameDownload.suggestedFilename()).toBe("Menu download-game.zip");
  const gamePath = test.info().outputPath("menu-download-game.zip");
  await gameDownload.saveAs(gamePath);
  const gameArchive = await readGameZip(new Uint8Array(await readFile(gamePath)));
  expect(gameArchive.project).toBeUndefined();

  const third = await openGameDownload(page, card);
  const sourceButton = third.getByTestId("download-source-files");
  await expect(sourceButton).toContainText("Source files");
  await expect(sourceButton).toContainText(
    "For other AGI tools. The playable game, with its LOGIC, words and objects as text.",
  );
  const sourcePending = page.waitForEvent("download");
  await sourceButton.click();
  const sourceDownload = await sourcePending;
  expect(sourceDownload.suggestedFilename()).toBe("Menu download-source.zip");
  await expect(third).toBeHidden();
  const source = await readZipEntries(
    new Uint8Array(await readFile((await sourceDownload.path())!)),
  );
  expect(new TextDecoder().decode(source.get("SRC/LOGIC0.TXT"))).toContain("A quiet start.");

  const fourth = await openGameDownload(page, card);
  await page.keyboard.press("Escape");
  await expect(fourth).toBeHidden();
  await expect(card.getByRole("button", { name: "Game actions", exact: true })).toBeFocused();
});

test("a new game downloads under its own name, with no note about its starting code", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-title").fill("Who? Me: the quest");
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-download-game").click();
  const inGame = page.getByTestId("settings-download-dialog");
  await expect(inGame).toBeVisible();
  // The scan runs after the dialog opens: give a wrong note time to show.
  await observe(page, 20);
  await expect(inGame.getByTestId("export-work-in-progress")).toHaveCount(0);
  await inGame.getByTestId("download-cancel").click();
  await page.getByTestId("btn-exit").click();
  const card = savedGameCard(page, "Who? Me: the quest");
  for (const [width, height] of [
    [390, 844],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height });
    const dialog = await openGameDownload(page, card);
    await observe(page, 20);
    await expect(dialog.getByTestId("export-work-in-progress")).toHaveCount(0);
    await page.screenshot({
      animations: "disabled",
      scale: "css",
      path: test.info().outputPath(`download-${width}.png`),
    });
    await dialog.getByTestId("download-cancel").click();
  }
  const dialog = await openGameDownload(page, card);
  const downloading = page.waitForEvent("download");
  await dialog.getByTestId("export-library-game").click();
  expect((await downloading).suggestedFilename()).toBe("Who Me the quest-game.zip");
});

test("the source files of a game in Create keep the creator's own LOGIC text", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-title").fill("Open quest");
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-download-game").click();
  const dialog = page.getByTestId("settings-download-dialog");
  const downloading = page.waitForEvent("download");
  await dialog.getByTestId("download-source-files").click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("Open quest-source.zip");
  await expect(dialog).toBeHidden();
  const entries = await readZipEntries(new Uint8Array(await readFile((await download.path())!)));
  const logic = new TextDecoder().decode(entries.get("SRC/LOGIC1.TXT"));
  expect(logic).toMatch(/^#include "globals\.txt"\n/);
  expect(logic).toContain("// On room entry, draw the clearing and place the hero.");
});

test("the in-game Settings sheet has one Download… opening the same dialog", async ({ page }) => {
  await playTutorialOnce(page);
  await savedGameCard(page, "Adventure Department")
    .getByTestId("catalog-play-adventure-department")
    .click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);

  await openGameOptions(page, "settings-menu");
  const section = page
    .getByTestId("settings-menu-menu")
    .getByRole("region", { name: "This game", exact: true });
  await expect(section.getByTestId("btn-edit-game")).toHaveCount(0);
  await expect(section.getByTestId("btn-download-game")).toBeVisible();
  await expect(section.getByTestId("btn-save-files")).toBeVisible();
  await expect(section.getByTestId("btn-start-over")).toBeVisible();
  await expect(section.getByTestId("btn-export-game")).toHaveCount(0);
  await expect(section.getByRole("button")).toHaveCount(3);

  await section.getByTestId("btn-download-game").click();
  const dialog = page.getByTestId("settings-download-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("download-library-game")).toBeVisible();
  await expect(dialog.getByTestId("export-library-game")).toBeVisible();

  const pending = page.waitForEvent("download");
  await dialog.getByTestId("export-library-game").click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  await expect(dialog).toBeHidden();
});

test("Home's main button continues the game used last, also one made but never played", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const button = page.getByTestId("intro-primary");
  const card = page.getByTestId("home-continue");
  await expect(button).toHaveText("Play the tutorial");

  // A game somebody gave the player is on the shelf, but nobody has used it here.
  await seedOwnedGame(page, "given", "Given");
  await expect(savedGameCard(page, "Given")).toBeVisible();
  await expect(button).toHaveText("Play the tutorial");

  await seedOwnedGame(page, "first-made", "First made", false);
  await expect(button).toHaveText("Continue First made");
  await expect(card).toContainText("Edited just now");
  await expect(card.getByRole("img", { name: "First made, first room" })).toBeVisible();
  await expect(card.getByText("Autosaved")).toHaveCount(0);
  await reviewShot(page, "home-continue-made-1280");
  await page.setViewportSize({ width: 390, height: 844 });
  await reviewShot(page, "home-continue-made-390");
  await page.setViewportSize({ width: 1280, height: 720 });

  // It has no saved progress, so it goes on where it was made.
  await button.click();
  await expect(page.getByRole("radio", { name: "Create", exact: true })).toBeChecked();
  await expect(
    page.getByRole("heading", { name: "First made", exact: true, level: 1 }),
  ).toBeVisible();
  await page.getByTestId("btn-exit").click();

  // Playing another game makes that the last one; making one more takes it back.
  await savedGameCard(page, "Given").getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("input-line")).toBeVisible();
  await waitForAutosaveAfter(page, 0);
  await page.getByTestId("btn-exit").click();
  await expect(button).toHaveText("Continue Given");
  await expect(card.getByText("Autosaved")).toBeVisible();
  await seedOwnedGame(page, "then-made", "Then made", false);
  await expect(button).toHaveText("Continue Then made");
  // A change to the played game is using it, too.
  await seedOwnedGame(page, "given", "Given");
  await expect(button).toHaveText("Continue Given");
});

test("Home continues a person's own game that was played and then changed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const button = page.getByTestId("intro-primary");
  const hero = page.getByTestId("home-continue");
  await seedOwnedGame(page, "changed", "Changed", false);
  const card = savedGameCard(page, "Changed");
  await card.getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("input-line")).toBeVisible();
  await waitForAutosaveAfter(page, 0);
  await page.getByTestId("btn-exit").click();
  await expect(button).toHaveText("Continue Changed");
  await expect(hero.getByText("Autosaved")).toBeVisible();

  await seedOwnedGame(page, "changed", "Changed", false, 4);
  await expect(button).toHaveText("Continue Changed");
  await expect(hero).toContainText("Edited just now");
  // Both cards show the game as it is now, not the screen that was played.
  await expect(hero.getByRole("img", { name: "Changed, first room" })).toBeVisible();
  await expect(card).toContainText("Updated · starts fresh");
  await expect(card.getByRole("img", { name: "Changed, first room" })).toBeVisible();
  await reviewShot(page, "home-continue-changed-1280");
  await page.setViewportSize({ width: 390, height: 844 });
  await reviewShot(page, "home-continue-changed-390");
  await button.click();
  await expect(page.getByRole("radio", { name: "Create", exact: true })).toBeChecked();
});

test("a Project file opened in another browser is the person's own game, with Edit", async ({
  page,
  browser,
}) => {
  await page.getByTestId("create-adventure-toggle").click();
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByTestId("local-create-title").fill("Moved house");
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1);
  await page.getByTestId("btn-exit").click();
  const dialog = await openGameDownload(page, savedGameCard(page, "Moved house"));
  const downloading = page.waitForEvent("download");
  await dialog.getByTestId("download-library-game").click();
  const file = (await (await downloading).path())!;

  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  try {
    const other = await context.newPage();
    await other.goto(page.url());
    await other.getByTestId("game-zip-input").setInputFiles(file);
    const card = savedGameCard(other, "Moved house");
    await expect(card).toContainText("Yours");
    await expect(other.getByTestId("intro-primary")).toHaveText("Continue Moved house");
    await other.screenshot({ path: test.info().outputPath("project-file-1280.png") });
    await card.getByTestId("edit-own-game").click();
    await expect(other.getByRole("radio", { name: "Create", exact: true })).toBeChecked();
    await waitForRoom(other, 1);
  } finally {
    await context.close();
  }
});
