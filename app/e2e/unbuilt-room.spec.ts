import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildZip } from "../src/archive/zip.ts";
import {
  enterCreateMode,
  isolateStorage,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  waitForRoom,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";

/**
 * Room 1 is there; "east" leads to room 3, which nobody has made. "run" leads there too, 120
 * cycles later.
 */
async function addUnfinishedGame(page: Page): Promise<void> {
  const game = createContainer();
  const dictionary = new Map([
    ["east", 10],
    ["run", 11],
  ]);
  for (const [num, source] of [
    [0, "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;"],
    [
      1,
      `if (isset(f5)) {
         load.pic(v0); draw.pic(v0); show.pic();
         display(4,2,"Room one."); accept.input();
       }
       if (said("east")) { new.room(3); }
       if (said("run")) { set(f200); display(6,2,"Running."); }
       if (isset(f200)) { increment(v200); if (greatern(v200,120)) { new.room(3); } }
       return;`,
    ],
  ] as const)
    game.putResource("logic", num, assembleLogic(source, { dictionary }).payload);
  game.putResource(
    "picture",
    1,
    new Uint8Array([0xf0, 0x02, 0xf8, 80, 80, 0xf0, 0x01, 0xf6, 10, 120, 150, 120, 0xff]),
  );
  game.putFile("WORDS.TOK", buildWordsTok([...dictionary].map(([word, id]) => ({ word, id }))));
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "unfinished.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data })))),
  });
  await expect(page.getByTestId("game-import-ready")).toContainText("unfinished");
}

async function say(page: Page, command: string): Promise<void> {
  await page.getByTestId("input-line").fill(command);
  await page.getByTestId("input-line").press("Enter");
}

const walkEast = (page: Page) => say(page, "east");

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`an exit to a room nobody has made keeps the screen and offers the way back ${width} ${width === 390 ? "@phone" : "@webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await addUnfinishedGame(page);
    await savedGameCard(page, "unfinished").getByTestId("btn-resume-cached").click();
    await waitForRoom(page, 1);
    await waitForAutosaveAfter(page, (await textHook(page)).cycle);

    await walkEast(page);
    const note = page.getByTestId("unbuilt-room-note");
    await expect(note).toBeVisible();
    await expect(note).toContainText("This room isn't built yet.");
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("not in container")).toHaveCount(0);
    await reviewShot(page, `unbuilt-room-${width}`);

    await note.getByRole("button", { name: "Go back", exact: true }).click();
    await expect(note).toBeHidden();
    await waitForRoom(page, 1);
    await waitForCycles(page, 5);
    expect((await textHook(page)).rows.join("\n")).toContain("Room one.");

    // Leaving from the notice keeps the last save too: the reload continues in room 1.
    await walkEast(page);
    await expect(note).toBeVisible();
    await page.reload();
    await waitForRoom(page, 1);
    await waitForCycles(page, 5);
    await expect(note).toBeHidden();
  });

test("in Create an exit to a room nobody has made keeps the editors open", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await addUnfinishedGame(page);
  await savedGameCard(page, "unfinished").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await enterCreateMode(page);
  await page.getByTestId("part-room:1").click();
  await waitForCycles(page, 5);
  await walkEast(page);
  const note = page.getByTestId("unbuilt-room-note");
  await expect(note).toContainText("Room 3 isn't built yet.");
  await expect(note).toBeInViewport({ ratio: 1 });
  await reviewShot(page, "unbuilt-room-create");
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await note.getByRole("button", { name: "Restart", exact: true }).click();
  await expect(note).toBeHidden();
  await waitForRoom(page, 1);
  await waitForCycles(page, 5);
});

test("Start over leaves an unbuilt room that the last save leads back to @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await addUnfinishedGame(page);
  await savedGameCard(page, "unfinished").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  // Switching to another app saves the hero on the way out. The page does it in the frame that
  // shows the run: a poll from outside can come after the hero has left.
  const saved = page.evaluate(
    () =>
      new Promise<void>((done) => {
        const look = () => {
          if (!window.__AGI_TEXT__?.rows.join("\n").includes("Running."))
            return requestAnimationFrame(look);
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "hidden",
          });
          document.dispatchEvent(new Event("visibilitychange"));
          done();
        };
        look();
      }),
  );
  await say(page, "run");
  await saved;
  const note = page.getByTestId("unbuilt-room-note");
  await expect(note).toBeVisible();
  await note.getByRole("button", { name: "Go back", exact: true }).click();
  await expect(note).toBeHidden();
  await expect(note, "the save itself leads out again").toBeVisible();
  await expect(note).toBeInViewport({ ratio: 1 });
  await reviewShot(page, "unbuilt-room-start-over");

  await note.getByRole("button", { name: "Start over", exact: true }).click();
  await expect(note).toBeHidden();
  await waitForRoom(page, 1);
  // Longer than the run, which would have led out again.
  await waitForCycles(page, 130);
  await expect(note).toBeHidden();
  expect((await textHook(page)).rows.join("\n")).not.toContain("Running.");
});

for (const way of ["Go back", "Start over"] as const)
  test(`Play after a look in Create says once that the room isn't built, and ${way} plays on`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await addUnfinishedGame(page);
    await savedGameCard(page, "unfinished").getByTestId("btn-resume-cached").click();
    await waitForRoom(page, 1);
    await waitForAutosaveAfter(page, (await textHook(page)).cycle);
    await walkEast(page);
    const note = page.getByTestId("unbuilt-room-note");
    await expect(note).toBeVisible();
    await page.getByRole("radio", { name: "Create", exact: true }).click();
    await expect(page.getByTestId("parts-list")).toBeVisible();
    // Create's own game may leave the room; the player's game has not.
    if (way === "Start over") {
      await page.getByTestId("part-room:1").click();
      await note.getByRole("button", { name: "Restart", exact: true }).click();
      await expect(note).toBeHidden();
    }
    await page.getByRole("radio", { name: "Play", exact: true }).click();
    await expect(note).toHaveText(/Room 3 isn't built yet\.\s*Go back\s*Start over/);
    await expect(page.getByTestId("return-notice")).toHaveCount(0);
    await reviewShot(page, `unbuilt-room-play-again-${way === "Go back" ? "back" : "over"}`);

    await note.getByRole("button", { name: way, exact: true }).click();
    await expect(page.getByRole("radio", { name: "Play", exact: true })).toBeChecked();
    await expect(note).toBeHidden();
    await waitForRoom(page, 1);
    await waitForCycles(page, 5);
    expect((await textHook(page)).rows.join("\n")).toContain("Room one.");
    await expect(page.getByTestId("return-notice")).toHaveCount(0);
  });
