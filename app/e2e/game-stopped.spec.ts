import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildZip } from "../src/archive/zip.ts";
import {
  editFromCard,
  enterCreateMode,
  isolateStorage,
  savedGameCard,
  textHook,
  waitForAutosaveAfter,
  waitForCycles,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import { replaceWorkspaceDocument } from "./workspaceShared.ts";

/** What the player types, the mistake it sets off, and what the creator reads about it. */
const MISTAKES = [
  ["picture", "assignn(v201,77); load.pic(v201);", "PICTURE 77 is missing."],
  ["view", "assignn(v201,77); load.view.v(v201);", "VIEW 77 is missing."],
  ["sound", "load.sound(77);", "SOUND 77 is missing."],
  ["call", "assignn(v201,77); call.v(v201);", "LOGIC 77 is missing."],
  ["luck", "random(1,0,v202);", "divides by a zero range"],
] as const;

const FIRST_LOGIC = "if (equaln(v0,0)) { new.room(1); } call.v(v0); return;";
const ROOM = `if (isset(f5)) {
  load.pic(v0); draw.pic(v0); show.pic();
  display(4,2,"Room one."); accept.input();
}
`;

/** A game from another editor: its LOGIC has no text of its own. */
async function addGame(page: Page): Promise<void> {
  const game = createContainer();
  const dictionary = new Map<string, number>([
    ...MISTAKES.map(([word], index) => [word, 10 + index] as const),
    ["halve", 30],
    ["leave", 31],
  ]);
  const room = `${ROOM}${MISTAKES.map(([word, code]) => `if (said("${word}")) { ${code} }`).join("\n")}
if (said("leave")) { new.room(9); }
if (said("halve")) { assignn(v203,9); divn(v203,0); display(6,2,"Halved."); }
return;`;
  for (const [num, source] of [FIRST_LOGIC, room].entries())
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
    name: "mistakes.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data })))),
  });
  await expect(page.getByTestId("game-import-ready")).toContainText("mistakes");
}

async function say(page: Page, command: string): Promise<void> {
  await page.getByTestId("input-line").fill(command);
  await page.getByTestId("input-line").press("Enter");
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`a room that stops at once after Update keeps the creator in Create, and the note leads to the line ${width}${width === 390 ? " @phone" : " @webkit-desktop"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await addGame(page);
    await editFromCard(page, savedGameCard(page, "mistakes"));
    await waitForRoom(page, 1);
    const broken = `// The old way to show a room.\nif (isset(f5)) {\n  random(8, 8, v50);\n  load.pic(v50);\n  draw.pic(v50);\n  show.pic();\n}\nreturn;`;
    await replaceWorkspaceDocument(page, "logic:1", broken, false);
    await page.keyboard.press("ControlOrMeta+Enter");

    const note = page.getByTestId("game-stopped-note");
    await expect(note).toContainText("The game stopped at LOGIC 1, line 4: PICTURE 8 is missing.");
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("workspace-pending")).toBeHidden();
    await reviewShot(page, `game-stopped-${width}`);

    await note.getByRole("button", { name: "Go to error", exact: true }).click();
    const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
    await expect(editor.locator(".view-lines")).toContainText("load.pic(v50)");
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { monaco } = await import("/src/studio/logic/monacoLanguage.ts");
          return monaco.editor
            .getEditors()
            .find((one) => one.getDomNode()?.offsetParent)
            ?.getPosition()?.lineNumber;
        }),
      )
      .toBe(4);
    await reviewShot(page, `game-stopped-line-${width}`);

    // The edit is the game's, and a repair starts the room again.
    await replaceWorkspaceDocument(page, "logic:1", broken.replace("8, 8", "1, 1"), false);
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(note).toHaveCount(0);
    await waitForCycles(page, 5);
  });

test("in Create every mistake a player sets off says where it is, and Restart plays on", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await addGame(page);
  await savedGameCard(page, "mistakes").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await enterCreateMode(page);
  await page.getByTestId("part-room:1").click();
  const note = page.getByTestId("game-stopped-note");
  for (const [word, , reason] of MISTAKES) {
    await waitForCycles(page, 5);
    await say(page, word);
    await expect(note).toContainText(/The game stopped at LOGIC 1, line \d+: /);
    await expect(note).toContainText(reason);
    await expect(page.getByTestId("parts-list")).toBeVisible();
    await note.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(note).toBeHidden();
  }
  // The interpreter divides by zero without stopping.
  await waitForCycles(page, 5);
  await say(page, "halve");
  await expect.poll(async () => (await textHook(page)).rows.join("\n")).toContain("Halved.");
});

test("a game that stops before its first room still opens in Create, and its repair starts it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await addGame(page);
  await editFromCard(page, savedGameCard(page, "mistakes"));
  await waitForRoom(page, 1);
  const broken = `random(77,77,v201);\nload.view.v(v201);\n${FIRST_LOGIC}`;
  await replaceWorkspaceDocument(page, "logic:0", broken, false);
  await page.keyboard.press("ControlOrMeta+Enter");
  const note = page.getByTestId("game-stopped-note");
  const says = "The game stopped at LOGIC 0, line 2: VIEW 77 is missing.";
  await expect(note).toContainText(says);
  await expect(page.getByTestId("workspace-pending")).toBeHidden();
  await workspaceSaved(page);

  // A reload starts the game anew, and it reaches no room.
  await page.reload();
  await expect(note).toContainText(says);
  await replaceWorkspaceDocument(page, "logic:0", FIRST_LOGIC, false);
  await reviewShot(page, "game-stopped-before-a-room");
  await note.getByRole("button", { name: "Update and restart", exact: true }).click();
  await expect(note).toBeHidden();
  await waitForRoom(page, 1);
  await waitForCycles(page, 5);
});

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test(`a game that stops in Play says why on Home, and Edit in Create opens it ${width}${width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await addGame(page);
    const card = savedGameCard(page, "mistakes");
    await card.getByTestId("btn-resume-cached").click();
    await waitForRoom(page, 1);
    await waitForAutosaveAfter(page, (await textHook(page)).cycle);
    await say(page, "picture");
    const says = page.getByTestId("error-panel");
    await expect(says).toHaveText("mistakes stopped: PICTURE 77 is missing.");
    await expect(says).toBeInViewport({ ratio: 1 });
    await reviewShot(page, `game-stopped-play-${width}`);
    await editFromCard(page, card);
    await expect(page.getByTestId("project-tab-logic:1")).toHaveAttribute("aria-selected", "true");
    await waitForRoom(page, 1);
    await waitForCycles(page, 5);
  });

test("a game that stopped in Play goes back in its timeline, and Undo rewind returns to where it stopped", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await addGame(page);
  await savedGameCard(page, "mistakes").getByTestId("btn-resume-cached").click();
  await waitForRoom(page, 1);
  await waitForCycles(page, 60);
  await say(page, "leave");
  const note = page.getByTestId("unbuilt-room-note");
  await expect(note).toBeVisible();

  await page.getByTestId("btn-transport-pause").click();
  const timeline = page.getByTestId("history-timeline");
  const resume = page.getByTestId("btn-history-resume");
  const look = async (part: number) => {
    const box = (await timeline.boundingBox())!;
    await timeline.click({ position: { x: box.width * part, y: box.height / 2 } });
    await expect(resume).toBeEnabled();
  };
  // Watched to its end, it stands at the last good moment, which the game can go on from.
  await look(0.9);
  await page.getByTestId("btn-history-watch").click();
  await expect(page.getByTestId("history-pos")).toContainText("Room 1 · 100%");
  await expect(resume).toBeEnabled();
  await expect(page.getByTestId("history-error")).toHaveCount(0);
  await expect(page.getByTestId("history-diverged")).toHaveCount(0);
  await reviewShot(page, "game-stopped-timeline");

  await look(0.3);
  await resume.click();
  await waitForCycles(page, 5);
  await expect(note).toBeHidden();

  // The word the player typed still waits there, so the game stops again.
  const undo = page.getByTestId("btn-undo-rewind");
  await undo.click();
  await expect(note).toBeVisible();

  // From there, with the timeline closed, it goes to the earlier game and back again.
  await undo.click();
  await expect(note).toBeHidden();
  await waitForCycles(page, 5);
  await undo.click();
  await expect(note).toBeVisible();
  await expect(page.getByTestId("history-error")).toHaveCount(0);
});

test("after a mistake in the way a room starts, Undo start over returns to the game from before, with the change", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await addGame(page);
  await editFromCard(page, savedGameCard(page, "mistakes"));
  await waitForRoom(page, 1);
  await waitForCycles(page, 20);
  const broken = `if (isset(f5)) {\n  random(8, 8, v50);\n  load.pic(v50);\n}\nreturn;`;
  await replaceWorkspaceDocument(page, "logic:1", broken, false);
  await page.keyboard.press("ControlOrMeta+Enter");
  const stopped = page.getByTestId("game-stopped-note");
  await expect(stopped).toContainText("PICTURE 8 is missing.");

  // The mistake is still there, so a game that starts over stops in the same room.
  await page.getByTestId("settings-menu").click();
  await page.getByTestId("btn-start-over").click();
  const undo = page.getByRole("button", { name: "Undo start over", exact: true });
  await expect(undo).toBeVisible();
  await expect(stopped).toBeVisible();

  await undo.click();
  await expect.poll(async () => (await textHook(page)).rows.join("\n")).toContain("Room one.");
  await waitForCycles(page, 5);
  await expect(stopped).toBeHidden();
  await expect(page.getByTestId("history-error")).toHaveCount(0);
  const editor = page.getByTestId("workspace-logic-editor").filter({ visible: true });
  await expect(editor.locator(".view-lines")).toContainText("load.pic(v50)");
  await reviewShot(page, "game-stopped-start-over-undone");
});
