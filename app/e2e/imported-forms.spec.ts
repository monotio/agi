import type { Page } from "@playwright/test";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { createContainer } from "../../src/container/container.ts";
import { buildPublicGameZip } from "../src/archive/projectArchive.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import {
  editFromCard,
  isolateStorage,
  savedGameCard,
  screenText,
  waitForRoom,
  workspaceUpdated,
} from "./engineProbe.ts";
import { expect, reviewShot, test } from "./test.ts";
import {
  clickContextAction,
  focusWorkspaceGame,
  openParts,
  workspaceDocument,
} from "./workspaceShared.ts";

const room = (num: number, x: number) => `
if (isset(f5)) {
  assignn(v30, ${num});
  load.pic(v30);
  draw.pic(v30);
  load.view(1);
  animate.obj(o0);
  set.view(o0, 1);
  position(o0, ${x}, 130);
  draw(o0);
  show.pic();
  accept.input();
}
if (said("look", "tree")) { print("A tall tree."); }
if (isset(f40)) {
  if (said("open", "door")) { print("It is locked."); }
}
return;
`;

async function importGame(page: Page): Promise<void> {
  const cel = { width: 8, height: 24, transparentColor: 15, pixels: Array(192).fill(4) };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents: {
      "logic:0": "if (!isset(f200)) { set(f200); new.room(1); v40 = 60; set.v(v40); } call.v(v0);",
      "logic:1": room(1, 60),
      "logic:2": room(2, 30),
      "picture:1": "vis 2\nfill 0,0\nend",
      "picture:2": "vis 1\nfill 0,0\nend",
      "view:1": JSON.stringify({ loops: [{ cels: [cel] }] }),
      words: JSON.stringify([
        ["look", 100],
        ["tree", 101],
        ["open", 102],
        ["door", 103],
      ]),
      inventory: "[]",
    },
    profileId: "2.936",
  });
  const zip = buildPublicGameZip({
    title: "Old woods",
    files: Object.fromEntries(compiled.files()),
  });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "old-woods.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(zip),
  });
  await editFromCard(page, savedGameCard(page, "Old woods"));
  await waitForRoom(page, 1);
  // Edit opens a part, and on a phone that part lies over the list.
  await expect(page.getByTestId("workspace-editor")).toBeVisible();
}

/** The bytes of a LOGIC that nobody has edited, or undefined once it is text. */
function untouched(page: Page, key: string): Promise<string | undefined> {
  return page.evaluate((key) => {
    const probe = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
    const content = probe.__AGI_PROJECT__.getSession().workingSnapshot().read(key)?.content;
    return content instanceof Uint8Array ? content.join() : undefined;
  }, key);
}

async function openForm(page: Page, action: string) {
  await clickContextAction(page, `room-action-${action}`);
  return page.getByTestId("workspace-guided-form");
}

for (const width of [1280, 390] as const)
  test(`the forms add lines to the LOGIC of an imported game, and Undo takes them out, at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
    await importGame(page);
    const shot = (name: string) => reviewShot(page, `imported-${name}-${width}`);
    await openParts(page);
    await page.getByTestId("part-room:1").click();
    const original = await untouched(page, "logic:1");
    const behind = await untouched(page, "logic:2");
    expect(original).toBeDefined();

    // The form starts from the hero that the room has.
    const hero = await openForm(page, "place-ego");
    await expect(hero.getByRole("button", { name: "Update hero", exact: true })).toBeVisible();
    await hero.getByText("Exact numbers", { exact: true }).click();
    await expect(hero.getByLabel("X", { exact: true })).toHaveValue("60");
    await expect(hero.getByLabel("Y", { exact: true })).toHaveValue("130");
    await shot("hero");
    await hero.getByRole("button", { name: "Cancel", exact: true }).click();

    const answer = await openForm(page, "response");
    const sentence = answer.getByLabel("When the player types…", { exact: true });
    await sentence.fill("open the door");
    await answer.getByLabel("The game says…", { exact: true }).fill("The moon is full.");
    // The room answers that inside another if. The form says where, and Add stays open to use.
    const note = answer.getByText("Line 20 can already answer “open door”.", { exact: true });
    await expect(note).toBeVisible();
    await expect(answer.getByRole("button", { name: "Add", exact: true })).toBeEnabled();
    await shot("already");
    await sentence.fill("look at the moon");
    await expect(note).toBeHidden();
    await expect(answer.getByTestId("guided-parser-check")).toContainText("look moon");
    await shot("answer");
    await answer.getByRole("button", { name: "Add", exact: true }).click();
    await expect(answer).toBeHidden();
    await workspaceUpdated(page);
    const text = await workspaceDocument(page, "logic:1");
    expect(text).toContain('if (said("look", "moon"))');
    expect(text).toContain('if (said("look", "tree"))');
    expect(await untouched(page, "logic:2"), "the other room keeps its bytes").toBe(behind);
    await shot("added");

    await focusWorkspaceGame(page);
    await page.keyboard.type("look at moon");
    await page.keyboard.press("Enter");
    await expect.poll(() => screenText(page)).toContain("The moon is full.");
    await page.keyboard.press("Enter");

    await page.getByTestId("workspace-undo").click();
    await workspaceUpdated(page);
    await expect.poll(() => untouched(page, "logic:1")).toBe(original);
  });

test("a word that an imported game misses is taught and answered in Words", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await importGame(page);
  await page.getByTestId("part-words").click();
  const words = page.getByTestId("workspace-words-editor").filter({ visible: true });
  await words.getByLabel("A sentence a player might type").fill("look moon");
  await words.getByRole("button", { name: "Teach “moon”…", exact: true }).click();
  const teach = words.getByRole("form", { name: "Teach moon", exact: true });
  await teach.getByLabel("The game says…", { exact: true }).fill("The moon is full.");
  await reviewShot(page, "imported-teach-1280");
  await teach.getByRole("button", { name: "Add", exact: true }).click();
  await expect(teach).toBeHidden();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('if (said("look", "moon"))');
});

test("a sentence plays a sound in an imported game that sets flags by number", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await importGame(page);
  await page.getByTestId("part-room:1").click();
  const original = await untouched(page, "logic:1");
  const form = await openForm(page, "play-sound");
  await form.getByLabel("When the player types…", { exact: true }).fill("ring the bell");
  await form.getByRole("button", { name: "Discovery", exact: true }).click();
  await reviewShot(page, "imported-sound-1280");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expect(form).toBeHidden();
  await workspaceUpdated(page);
  expect(await workspaceDocument(page, "logic:1")).toContain('if (said("ring", "bell"))');
  await page.getByTestId("workspace-undo").click();
  await workspaceUpdated(page);
  await expect.poll(() => untouched(page, "logic:1")).toBe(original);
});
