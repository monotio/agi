import type { Page } from "@playwright/test";
import type { WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import type { EngineStateReport } from "../../src/runtime/engine.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { gameRevision } from "../src/project/gameMetadata.ts";
import { expect, reviewShot, test } from "./test.ts";
import {
  isolateStorage,
  openGameOptions,
  openPlayMore,
  savedGameCard,
  textHook,
  waitForCycles,
  waitForRoom,
} from "./engineProbe.ts";

/**
 * Start over keeps the earlier sessions on the timeline. Right after it, a
 * note offers Undo start over; the timeline marks where the fresh session
 * began, and that mark stays once the note has gone.
 */

const note = (page: Page) => page.getByTestId("start-over-note");
const startedOverMarks = (page: Page) => page.locator(".transport-marker--restart");

/** Read the stopped worker state; a heartbeat can still precede the stop input. */
async function stoppedState(page: Page): Promise<EngineStateReport> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const probe = (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } })
          .__AGI_PROJECT__;
        return (await probe.query("state"))?.egoDirection;
      }),
    )
    .toBe(0);
  const stopped = await page.evaluate(() => {
    const probe = (window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } })
      .__AGI_PROJECT__;
    return probe.query("state");
  });
  if (!stopped) throw new Error("The worker has no running game");
  return stopped;
}

/** Exit to Home and use Start over on the tutorial's saved card. */
async function startOverFromHome(page: Page): Promise<void> {
  await page.getByTestId("btn-exit").click();
  const card = savedGameCard(page, "Adventure Department");
  await expect(card).toBeVisible();
  const more = await openPlayMore(page, card);
  await more.getByTestId("start-library-game-over").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  // The room on the hook comes first: a fresh session posts its room entry
  // before its first frame, and a key pressed in between reaches nothing.
  // The game takes keys once its command line is enabled.
  await expect(page.getByTestId("input-line")).toBeEnabled();
}

test("Undo start over returns to the earlier session, and the timeline marks the start over @webkit-desktop", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForCycles(page, 2);
  const spawnX = (await textHook(page)).egoX;
  // No note on a first run: there is no earlier session to go back to.
  await expect(note(page)).toHaveCount(0);

  // Walk east, then stop, so the earlier session ends away from the spawn.
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(spawnX + 12);
  await page.keyboard.press("ArrowRight");
  await waitForCycles(page, 4);
  const stopped = await stoppedState(page);
  expect(stopped.room).toBe(1);

  await startOverFromHome(page);
  await expect.poll(async () => (await textHook(page)).egoX).toBe(spawnX);
  await expect(note(page)).toContainText("Started over.");
  const undo = note(page).getByRole("button", { name: "Undo start over", exact: true });
  await expect(undo).toBeVisible();
  await expect(undo, "the note never takes focus").not.toBeFocused();
  await expect(startedOverMarks(page)).toHaveCount(1);
  // The note sits clear of the command line: the engine's input row (22 of 25).
  await note(page).evaluate(async (el) => {
    await Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished));
  });
  const noteBox = (await note(page).boundingBox())!;
  const screen = (await page.locator(".game-surface:visible").boundingBox())!;
  const inputRowTop = screen.y + (screen.height * 22) / 25;
  // Fractional layout can land the note's edge a hair past the row (590.005
  // against 590 on CI): half a pixel covers no pixel of the input line.
  expect(noteBox.y + noteBox.height, "the note does not cover the input line").toBeLessThanOrEqual(
    inputRowTop + 0.5,
  );
  await reviewShot(page, "start-over-note");

  // The note waits for the player: well past its countdown with no input, it stays.
  await waitForCycles(page, 260, 30_000);
  await expect(note(page)).toBeVisible();

  await undo.click();
  await expect(note(page)).toHaveCount(0);
  await expect.poll(async () => (await textHook(page)).egoX).toBe(stopped.egoX);
  expect((await textHook(page)).room).toBe(stopped.room);
  // It was playing when Undo was pressed, so it plays on.
  await expect(page.getByTestId("btn-transport-pause")).toBeVisible();
  await waitForCycles(page, 4);
  // The short fresh session stays on the timeline but is not kept as a
  // branch: no Undo rewind or redo follows, as before the start over.
  await expect(page.getByTestId("btn-undo-rewind")).toHaveCount(0);
  expect(await page.evaluate(() => window.__AGI_STATE__?.historyView.branches)).toBe(0);
  await expect(page.getByTestId("history-error")).toHaveCount(0);
  await expect(startedOverMarks(page)).toHaveCount(1);
  await reviewShot(page, "after-undo-start-over");

  // Start over again. After the first input the note counts ten seconds of
  // game time, then goes; the mark stays.
  await startOverFromHome(page);
  await expect(note(page)).toBeVisible();
  await page.getByTestId("input-line").focus();
  await page.keyboard.type("l");
  await expect(note(page)).toBeHidden({ timeout: 20_000 });
  await expect(startedOverMarks(page)).toHaveCount(2);
  await reviewShot(page, "start-over-mark-stays");

  // Once more, from the game's own settings: walking into another room closes it.
  await page.getByTestId("settings-menu").click();
  await page.getByTestId("btn-start-over").click();
  await expect(note(page)).toBeVisible();
  await page.getByTestId("input-line").fill("east");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(note(page)).toHaveCount(0);
});

test("Undo after the game's own Start over returns to the exact moment it was used", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForCycles(page, 2);
  const spawnX = (await textHook(page)).egoX;

  // Walk east and stop inside room 1: the walk lives only in the session's
  // open recording, which no room entry, autosave or Exit has closed yet.
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(spawnX + 12);
  await page.keyboard.press("ArrowRight");
  await waitForCycles(page, 4);
  const stopped = await stoppedState(page);
  expect(stopped.room).toBe(1);

  await page.getByTestId("settings-menu").click();
  await page.getByTestId("btn-start-over").click();
  await expect.poll(async () => (await textHook(page)).egoX).toBe(spawnX);
  await note(page).getByRole("button", { name: "Undo start over", exact: true }).click();
  await expect(note(page)).toHaveCount(0);
  await expect(page.getByTestId("history-error")).toHaveCount(0);
  await expect.poll(async () => (await textHook(page)).egoX).toBe(stopped.egoX);
  const back = await textHook(page);
  expect([back.room, back.egoX, back.egoY]).toEqual([stopped.room, stopped.egoX, stopped.egoY]);
});

test("Start over hands an installed game's title screen the keyboard", async ({ page }) => {
  const game = createContainer();
  for (const [num, source] of [
    [0, "if (v0 == 0) { new.room(1); } call.v(v0); return;"],
    [1, 'display(10,4,"Press any key"); if (have.key()) { new.room(2); } return;'],
    [2, 'accept.input(); display(0,0,"Playing"); return;'],
  ] as const)
    game.putResource("logic", num, assembleLogic(source, { dictionary: new Map() }).payload);
  game.putFile("WORDS.TOK", new Uint8Array(52));
  const revision = await gameRevision(Object.fromEntries(game.files));
  await page.route("**/fixtures/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/fixtures/") return route.fulfill({ json: [{ folder: "title-game", revision }] });
    if (path === "/fixtures/title-game/") return route.fulfill({ json: [...game.files.keys()] });
    const bytes = game.files.get(path.split("/").at(-1)!);
    return route.fulfill(bytes ? { body: Buffer.from(bytes) } : { status: 404 });
  });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("boot-title-game").click();
  const input = page.getByTestId("input-line");
  await expect(input).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  // Keys reach the game once the command line is enabled, after the room's entry.
  await expect(input).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-start-over").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect(input).toBeEnabled();
  const keys = page.getByTestId("game-keys");
  await expect(keys).toBeVisible();
  await expect(keys).toHaveText("Keys go to the game");
  await page.keyboard.press("Enter");
  // The room transition can arrive before the first frame from that room.
  await expect
    .poll(async () => {
      const { room, rows } = await textHook(page);
      return [room, rows[0]?.trim()];
    })
    .toEqual([2, "Playing"]);
  await page.keyboard.type("look");
  await expect(input).toHaveValue("look");
  await expect(page.getByTestId("settings-menu-menu")).toBeHidden();
});

/** Storage refuses (true) or takes (false) this game's timeline writes. */
async function refuseTimeline(page: Page, refuse: boolean): Promise<void> {
  await page.evaluate((on) => {
    const w = window as unknown as { refuseHistory?: boolean };
    if (w.refuseHistory === undefined) {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (w.refuseHistory && (value as { projectId?: string }).projectId?.startsWith("history/"))
          throw new Error("Injected history write refusal");
        return key === undefined ? put.call(this, value) : put.call(this, value, key);
      };
    }
    w.refuseHistory = on;
  }, refuse);
}

test("the game's Start over waits for an unsaved timeline, and Start over anyway goes without it", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForCycles(page, 2);
  const spawnX = (await textHook(page)).egoX;
  const walkEastAndStop = async () => {
    await page.getByTestId("input-line").focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(spawnX + 12);
    await page.keyboard.press("ArrowRight");
    await waitForCycles(page, 4);
    const stopped = await stoppedState(page);
    expect(stopped.room).toBe(1);
    return stopped;
  };
  const startOver = async () => {
    await openGameOptions(page, "settings-menu");
    await page.getByTestId("btn-start-over").click();
  };
  const notice = page.getByTestId("start-over-history");
  const refused = async (stopped: { room: number; egoX: number; egoY: number }) => {
    await expect(notice.locator("p")).toHaveText(
      "This session's rewind timeline is not saved yet, so Start over stopped. Your game is as you left it.",
      { timeout: 15_000 },
    );
    // The notice has its own Retry, so the line about saving in the background steps back.
    await expect(page.getByTestId("history-unsaved")).toHaveCount(0);
    // The game plays on where it was.
    await waitForCycles(page, 2);
    const here = await textHook(page);
    expect([here.room, here.egoX, here.egoY]).toEqual([stopped.room, stopped.egoX, stopped.egoY]);
  };

  const stopped = await walkEastAndStop();
  await refuseTimeline(page, true);
  await startOver();
  await refused(stopped);
  await expect(page.getByTestId("start-over-note")).toHaveCount(0);
  expect(
    await notice.evaluate((el) => el.contains(document.activeElement)),
    "the notice never takes focus",
  ).toBe(false);
  await reviewShot(page, "start-over-refused");

  // Try again while storage still refuses: refused again.
  await page.getByTestId("start-over-retry").click();
  await expect(notice).toBeHidden();
  await refused(stopped);
  // Stay, from the keyboard.
  await page.getByTestId("start-over-stay").focus();
  await page.keyboard.press("Enter");
  await expect(notice).toBeHidden();

  // Start over anyway goes without the unsaved timeline.
  await startOver();
  await refused(stopped);
  await page.getByTestId("start-over-anyway").click();
  await expect.poll(async () => (await textHook(page)).egoX).toBe(spawnX);
  await expect(notice).toBeHidden();

  // Once storage takes the timeline again, Start over goes ahead.
  const again = await walkEastAndStop();
  expect(again.egoX).not.toBe(spawnX);
  await refuseTimeline(page, false);
  await startOver();
  await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(spawnX);
  await expect(notice).toBeHidden();
});
