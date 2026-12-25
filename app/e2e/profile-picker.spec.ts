import { test, expect, reviewShot } from "./test.ts";
import {
  chooseInterpreter,
  isolateStorage,
  openSavedGameDetails,
  savedGameCard,
  textHook,
} from "./engineProbe.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildZip } from "../src/archive/zip.ts";

function syntheticGame(): Buffer {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic(
      'assignn(v0, 1); display(5, 4, "Synthetic Profile Test"); accept.input(); return;',
      {
        dictionary: new Map(),
      },
    ).payload,
  );
  game.putFile("WORDS.TOK", new Uint8Array(52));
  const files = [...game.files].map(([name, data]) => ({ name, data }));
  return Buffer.from(buildZip(files));
}

async function importSynthetic(page: Parameters<typeof textHook>[0], name: string) {
  await page.getByTestId("game-zip-input").setInputFiles({
    name: `${name}.zip`,
    mimeType: "application/zip",
    buffer: syntheticGame(),
  });
}

test("an unrecognized game plays at once under the detected interpreter, and keeps a later choice", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await importSynthetic(page, "synthetic-choice");
  await expect(page.getByTestId("game-import-ready")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  const card = savedGameCard(page, "synthetic-choice");
  await card.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).profile).toBe("2.936");
  await expect.poll(async () => (await textHook(page)).profileKind).toBe("default");

  await page.goto("/");
  await chooseInterpreter(card, "2.411");
  await card.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).profile).toBe("2.411");

  // The same bytes imported again keep the stored choice.
  await page.goto("/");
  await importSynthetic(page, "synthetic-choice");
  await expect(page.getByTestId("game-import-ready")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(await openSavedGameDetails(card)).toContainText("2.411 (set for this game)");
});

test("the card's Details dialog names the interpreter, changes it and returns it to automatic", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  await importSynthetic(page, "synthetic-menu");

  const card = savedGameCard(page, "synthetic-menu");
  const picker = page.getByTestId("profile-picker-dialog");
  const select = page.getByTestId("profile-picker-select");

  // The interpreter choice lives in Details…, behind the row's Change… button.
  const details = await openSavedGameDetails(card);
  await expect(details).toContainText("2.936 (container default)");
  await details.getByTestId("interpreter-profile-menu-item").click();
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("heading")).toContainText("synthetic-menu");
  // A native modal: focus is inside it.
  expect(await picker.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
  // Automatic is selected, the detected default is marked and the options are grouped by platform.
  await expect(select).toHaveValue("");
  await expect(select.locator("option[value='2.936']")).toContainText("default");
  expect(
    await select.locator("optgroup").evaluateAll((g) => g.map((e) => e.getAttribute("label"))),
  ).toEqual(["PC v2", "PC v3", "Amiga", "Apple IIgs"]);
  await reviewShot(page, "interpreter-choice");
  await select.selectOption("2.440");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(await openSavedGameDetails(card)).toContainText("2.936 (container default)");
  await page.keyboard.press("Escape");

  await chooseInterpreter(card, "2.440");
  await card.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).profile).toBe("2.440");

  await page.goto("/");
  const reopened = await openSavedGameDetails(card);
  await expect(reopened).toContainText("2.440 (set for this game)");
  await reopened.getByTestId("interpreter-profile-menu-item").click();
  await expect(select).toHaveValue("2.440");
  await select.selectOption("");
  await page.getByTestId("profile-picker-confirm").click();
  await expect(picker).toBeHidden();
  const restored = await openSavedGameDetails(card);
  await expect(restored).toContainText("2.936 (container default)");
  await page.keyboard.press("Escape");
});
