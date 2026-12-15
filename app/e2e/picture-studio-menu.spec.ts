import type { Locator, Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { parseGameHash } from "../src/shell/shellRoute.ts";
import { testProjectId } from "../test/identity.ts";
import {
  cacheGame,
  enterCreateMode,
  openWorkspacePicture,
  textHook,
  waitForCycles,
  workspaceUpdated,
} from "./engineProbe.ts";
import { clickPictureCell, workspaceDocument } from "./workspaceShared.ts";
import { expect, test } from "./test.ts";

const PROJECT = testProjectId("picture-studio-menu");
const BLANK = "end\n";
const PICTURE = 5;

function menuGame() {
  const game = createContainer();
  const dictionary = new Map<string, number>();
  const logic = (source: string) => assembleLogic(source, { dictionary }).payload;
  game.putFile("WORDS.TOK", buildWordsTok([{ word: "look", id: 1 }]));
  game.putResource("picture", PICTURE, compilePictureSource(BLANK).bytes);
  game.putResource(
    "logic",
    0,
    logic("if(!isset(f200)){set(f200);accept.input();new.room(1);}return;"),
  );
  game.putResource(
    "logic",
    1,
    logic(
      `if(isset(f5)){assignn(v30,${PICTURE});load.pic(v30);draw.pic(v30);discard.pic(v30);show.pic();}return;`,
    ),
  );
  return game;
}

async function bootMenuGame(page: Page): Promise<void> {
  await page.goto("/");
  await cacheGame(page, {
    projectId: PROJECT,
    title: "Picture menu fixture",
    provider: "stub",
    model: "stub",
    imported: false,
    roomGeneration: true,
    authoringState: {
      authoring: {
        version: 1,
        bindings: {},
        world: {
          rooms: { "1": { title: "Canvas Room", description: "A blank canvas.", exits: {} } },
          facts: {},
          quests: {},
        },
      },
      sources: { logics: [], pictures: [[PICTURE, BLANK]] },
    },
    files: Object.fromEntries(menuGame().files),
    words: [["look", 1]],
  });
  await page.reload();
  if (!parseGameHash(new URL(page.url()).hash)) await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).room, { timeout: 30_000 }).toBe(1);
  await waitForCycles(page, 2);
}

async function openStudio(page: Page): Promise<Locator> {
  await bootMenuGame(page);
  await enterCreateMode(page);
  await openWorkspacePicture(page, 1);
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  return studio;
}

async function finishPath(page: Page): Promise<void> {
  const done = page.getByTestId("studio-path").getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeVisible();
  await done.click();
  await expect(page.getByTestId("studio-path")).toHaveCount(0);
}

function commandCount(source: string, command: "line" | "polygon"): number {
  return source.match(new RegExp(`^${command} `, "gm"))?.length ?? 0;
}

test("the canvas menu deletes the selected line or shape @webkit-desktop", async ({ page }) => {
  const studio = await openStudio(page);
  const source = () => workspaceDocument(page, `picture:${PICTURE}`);

  await studio.locator('button[data-tool="line"]').click();
  for (const [x, y] of [
    [40, 110],
    [60, 115],
    [70, 120],
  ] as const)
    await clickPictureCell(studio, x, y);
  await finishPath(page);
  await expect.poll(async () => commandCount(await source(), "line")).toBe(1);

  await studio.locator('button[data-tool="point"]').click();
  const lineHandles = studio.locator("[data-point]");
  await expect(lineHandles).toHaveCount(3);
  await lineHandles.nth(1).click({ button: "right" });
  const deleteLine = page.getByRole("menuitem", { name: "Delete line", exact: true });
  await expect(deleteLine).toBeVisible();
  await deleteLine.click();
  await expect.poll(async () => commandCount(await source(), "line")).toBe(0);
  await expect(lineHandles).toHaveCount(0);

  await studio.locator('button[data-tool="polygon"]').click();
  for (const [x, y] of [
    [40, 110],
    [70, 110],
    [70, 140],
    [40, 140],
  ] as const)
    await clickPictureCell(studio, x, y);
  await finishPath(page);
  await expect.poll(async () => commandCount(await source(), "polygon")).toBe(1);

  await studio.locator('button[data-tool="point"]').click();
  const shapeHandles = studio.locator("[data-point]");
  await expect(shapeHandles).toHaveCount(4);
  await shapeHandles.nth(1).click({ button: "right" });
  const deleteShape = page.getByRole("menuitem", { name: "Delete shape", exact: true });
  await expect(deleteShape).toBeVisible();
  await deleteShape.click();
  await expect.poll(async () => commandCount(await source(), "polygon")).toBe(0);
  await expect(shapeHandles).toHaveCount(0);
  await workspaceUpdated(page);
});
