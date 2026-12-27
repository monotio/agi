import type { BrowserContext, Page } from "@playwright/test";
import { providerReply } from "../../test/provider-stream.ts";
import {
  enterCreateMode,
  openWorldRoom,
  savedGameCard,
  textHook,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { openGame, refuseSaves, roomReply, walkEast } from "./roomGenerationShared.ts";
import { expect, test } from "./test.ts";

// A room that AI makes lives in its tab only until it is saved. While it is being made, or waits
// for the player, that tab keeps the game, and any other tab says why it did not open.
const KEPT = "This game is open in another tab. Close that tab, then try again.";

test.use({ viewport: { width: 1280, height: 720 } });

/** The first reply for a room is paid for and holds its picture. The rest waits for `finish`. */
async function answerRooms(context: BrowserContext) {
  const requests: string[] = [];
  const rest = Promise.withResolvers<void>();
  await context.route("**/api/openai/v1/responses", async (route) => {
    if (requests.push(route.request().postData() ?? "") > 1) {
      await rest.promise;
      // Stop or a closed tab may have ended this request already.
      return route.fulfill(roomReply(`rest-${requests.length}`)).catch(() => {});
    }
    return route.fulfill(
      providerReply("openai", {
        id: "paid",
        usage: { input_tokens: 0, output_tokens: 200_000 },
        output: [
          {
            type: "function_call",
            call_id: "paid-pic",
            name: "write_picture",
            arguments: JSON.stringify({ room: 2, source: "vis 3\nfill 0,0\nend\n" }),
          },
        ],
      }),
    );
  });
  return { requests, finish: rest.resolve };
}

async function buildRoom(page: Page, { requests }: { requests: string[] }): Promise<void> {
  await walkEast(page);
  await expect.poll(() => requests.length).toBe(2);
  await expect(page.getByTestId("room-generation-spent")).toHaveText("$2.00 of $5 spent");
}

/** Open the game that `page` has in one more tab, by its address. */
async function openAgain(page: Page): Promise<Page> {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  return tab;
}

async function expectKept(tab: Page): Promise<void> {
  await expect(tab.getByTestId("error-panel")).toHaveText(KEPT);
  await expect(tab.locator(".game-surface")).toHaveCount(0);
}

/** Press the game's button again. The message about the last attempt goes as the new one starts. */
async function tryAgain(tab: Page): Promise<void> {
  await tab.getByTestId("error-panel").evaluate((panel) => panel.setAttribute("data-last", ""));
  await savedGameCard(tab, "Room overlay").getByTestId("btn-resume-cached").click();
  await expect(tab.locator("[data-last]")).toHaveCount(0);
}

test("a tab that builds a room keeps its game until the room is there @webkit-desktop", async ({
  page,
  context,
}) => {
  await openGame(page, "Play");
  const rooms = await answerRooms(context);
  await buildRoom(page, rooms);

  const second = await openAgain(page);
  await expectKept(second);
  await second.screenshot({ path: test.info().outputPath("second-tab-kept.png") });
  await tryAgain(second);
  await expectKept(second);

  // Nothing changed in the first tab: the same request goes on and makes the room.
  await expect(page.getByTestId("other-tab-notice")).toHaveCount(0);
  await expect(page.getByTestId("room-generation-spent")).toHaveText("$2.00 of $5 spent");
  rooms.finish();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  expect(rooms.requests.length).toBe(2);

  await tryAgain(second);
  await waitForRoom(second, 2);
  await expect(second.getByTestId("error-panel")).toHaveCount(0);
  await expect(page.getByTestId("other-tab-notice")).toBeVisible();
});

test("a stopped room waits in its tab while another tab plays something else, and Continue finishes it", async ({
  page,
  context,
}) => {
  await openGame(page, "Play");
  const rooms = await answerRooms(context);
  await buildRoom(page, rooms);
  await page.getByTestId("room-generation-stop").click();
  await expect(page.getByTestId("room-generation-step")).toHaveText("Stopped. Your work is kept.");

  const second = await openAgain(page);
  await expectKept(second);
  await second.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(second, 1, { coldBoot: true });
  await expect(second.getByTestId("error-panel")).toHaveCount(0);

  await expect(page.getByTestId("room-generation-step")).toHaveText("Stopped. Your work is kept.");
  rooms.finish();
  await page.getByTestId("room-generation-continue").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  // The picture that was paid for went along.
  expect(rooms.requests.at(-1)).toContain("fill 0,0");
});

test("Take back waits for a room in the tab that has the game, and works once it is discarded @webkit-desktop", async ({
  page,
  context,
}) => {
  await openGame(page, "Play");
  const rooms = await answerRooms(context);
  const newer = await openAgain(page);
  await waitForRoom(newer, 1);
  const notice = page.getByTestId("other-tab-notice");
  await expect(notice).toBeVisible();
  const input = newer.getByTestId("input-line");
  if ((await textHook(newer)).modal) await input.press("Enter");
  await expect.poll(async () => (await textHook(newer)).modal).toBe(null);
  await buildRoom(newer, rooms);

  await notice.getByRole("button", { name: "Take back", exact: true }).click();
  await expect(notice).toContainText(KEPT);
  await expect(page.locator(".game-surface:visible")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("take-back-kept.png") });
  await expect(newer.getByTestId("room-generation-spent")).toHaveText("$2.00 of $5 spent");

  await newer.getByTestId("room-generation-stop").click();
  await newer.getByTestId("room-generation-discard").click();
  await expect(newer.getByTestId("room-generation")).toBeHidden();
  await notice.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(notice).toBeHidden();
  await expect(newer.getByTestId("other-tab-notice")).toBeVisible();
  await waitForRoom(page, 1);
});

test("a tab that closes while it builds a room leaves the game to the tab that tries again @webkit-desktop", async ({
  page,
  context,
}) => {
  await openGame(page, "Play");
  const rooms = await answerRooms(context);
  await buildRoom(page, rooms);
  const second = await openAgain(page);
  await expectKept(second);
  await page.close();
  await tryAgain(second);
  await waitForRoom(second, 1);
  await expect(second.getByTestId("error-panel")).toHaveCount(0);
});

test("a room built from the World map keeps the game in its tab too, also while it waits to be saved", async ({
  page,
  context,
}) => {
  await openGame(page, "Create");
  const rooms = await answerRooms(context);
  const storage = await refuseSaves(page);
  await page.getByTestId("btn-world-map").click();
  await page.getByTestId("btn-world-plan").click();
  const map = page.getByTestId("world-map");
  if (await map.getByTestId("world-all-rooms").isVisible())
    await map.getByTestId("world-all-rooms").click();
  await openWorldRoom(map, 2);
  await page.getByTestId("map-build-room").click();
  await expect.poll(() => rooms.requests.length).toBe(2);

  const second = await openAgain(page);
  await expectKept(second);
  // The finished room is in the game and waits to be saved, so the game stays with it.
  rooms.finish();
  await expect(map.getByTestId("map-plan-error")).toHaveText("Error: Could not save. Retry");
  await expectKept(await openAgain(page));
  await expect(page.getByTestId("other-tab-notice")).toHaveCount(0);
  await page.getByTestId("map-close").click();
  await storage.makeSpace();
  await page.getByTestId("workspace-saved").click();
  await workspaceSaved(page);

  await tryAgain(second);
  await waitForRoom(second, 1);
  await enterCreateMode(second);
  await expect(second.getByTestId("part-room:2:logic")).toBeVisible();
  expect(rooms.requests.length).toBe(2);
});
