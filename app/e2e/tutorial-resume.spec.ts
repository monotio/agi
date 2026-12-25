import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { testProjectId } from "../test/identity.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import {
  cacheGame,
  isolateStorage,
  savedGameCard,
  storedAutosave,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  waitForRoom,
} from "./engineProbe.ts";

const TUTORIAL_PROJECT_ID = "catalog-adventure-department-1.2.0";

/** Walk east and stop there, until a progress entry holds that place. */
async function walkEast(page: Page) {
  const spawnX = (await textHook(page)).egoX;

  // The checkpoint must hold a position that differs from the spawn.
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(spawnX + 12);
  await page.keyboard.press("ArrowRight");
  await waitForCycles(page, 4);
  const stopped = await textHook(page);
  expect(stopped.room).toBe(1);
  await waitForCycles(page, 2);
  expect((await textHook(page)).egoX, "ego must stand still before the progress entry").toBe(
    stopped.egoX,
  );

  // The host must have STORED a checkpoint taken after the walk before it is relied on.
  await waitForAutosaveAfter(page, stopped.cycle);
  return stopped;
}

test("the tutorial shelf offers Resume and restores the progress entry exactly", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForCycles(page, 2);
  const stopped = await walkEast(page);
  const checkpoint = await storedAutosave(page, TUTORIAL_PROJECT_ID);
  expect(checkpoint?.room).toBe(1);

  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  expect(new URL(page.url()).hash, "the menu must not name a game in the URL").toBe("");
  const play = page.getByTestId("catalog-play-adventure-department");
  await expect
    .soft(play, "the shelf must offer the progress entry, not a fresh start")
    .toHaveText("Resume");

  await play.click();
  await expect.poll(async () => (await textHook(page)).room).toBe(stopped.room);
  await expect(page).toHaveURL(new RegExp(`#play/${TUTORIAL_PROJECT_ID}$`));
  await expect
    .poll(async () => (await textHook(page)).egoX, {
      message: "the progress entry must be restored, not overwritten by a boot from room 1",
    })
    .toBe(stopped.egoX);
  await waitForCycles(page, 2);
  expect((await textHook(page)).egoX).toBe(stopped.egoX);
});

test("Continue at the top of Home resumes the place that another tab has stored since", async ({
  page,
  context,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);
  const home = await context.newPage();
  await home.goto("/");
  const proceed = home.getByTestId("intro-primary");
  await expect(proceed).toHaveText("Continue Adventure Department");

  await page.bringToFront();
  const stopped = await walkEast(page);
  await home.bringToFront();
  await proceed.click();
  await waitForRoom(home, stopped.room);
  await expect.poll(async () => (await textHook(home)).egoX).toBe(stopped.egoX);
});

test("a caption drawn only on room entry survives a browser reload", async ({ page }) => {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic("if(equaln(v0,0)){new.room(1);}call(1);return;", { dictionary: new Map() })
      .payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      `
    if (isset(f5)) {
      assignn(v60,1); load.pic(v60); draw.pic(v60); show.pic();
      display(5,2,"Only drawn on room entry."); accept.input();
    } return;`,
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  await isolateStorage(page);
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("caption-resume"),
    title: "Caption resume",
    provider: "stub",
    model: "local-playback",
    imported: true,
    roomGeneration: false,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect
    .poll(async () => (await textHook(page)).rows[5])
    .toContain("Only drawn on room entry.");
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);
  await expect(page).toHaveURL(/#play\/caption-resume$/);
  await page.reload();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect
    .poll(async () => (await textHook(page)).rows[5])
    .toContain("Only drawn on room entry.");
  await page.screenshot({ path: test.info().outputPath("resumed-caption.png") });
});

test("reloading from the menu stays on the menu and keeps offering Resume", async ({ page }) => {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic("if(equaln(v0,0)){new.room(1);}call(1);return;", { dictionary: new Map() })
      .payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      "if(isset(f5)){assignn(v60,1);load.pic(v60);draw.pic(v60);show.pic();accept.input();}return;",
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  await isolateStorage(page);
  await page.goto("/");
  await cacheGame(page, {
    projectId: testProjectId("menu-reload"),
    title: "Menu reload",
    provider: "stub",
    model: "local-playback",
    imported: true,
    roomGeneration: false,
    files: Object.fromEntries(game.files),
    words: [],
  });
  await page.reload();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await waitForAutosaveAfter(page, (await textHook(page)).cycle);
  await expect(page).toHaveURL(/#play\/menu-reload$/);

  // Eject into the menu with the checkpoint still stored: the URL must no
  // longer name a game, so a reload lands on the picker, not in the game.
  await page.getByTestId("btn-exit").click();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  await expect.poll(() => new URL(page.url()).hash).toBe("");

  await page.reload();
  await expect(page.getByTestId("saved-game-gallery")).toBeVisible();
  const card = savedGameCard(page, "Menu reload");
  await expect(card.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  expect((await textHook(page)).room, "no game may boot from a menu reload").toBe(0);
});
