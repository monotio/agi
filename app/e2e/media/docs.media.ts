import { expect, test } from "../test.ts";
import type { Page } from "@playwright/test";
import type { ProjectSession } from "../../src/project/projectSession.ts";
import { createStarterProject } from "../../../src/authoring/starterProject.ts";
import { createContainer } from "../../../src/container/container.ts";
import { assembleLogic } from "../../../src/logic/assembler.ts";
import { compilePictureSource } from "../../../src/picture/source.ts";
import { encodePngRgba } from "../../../src/creative/composite.ts";
import { EGA_RGB } from "../../../scripts/png.ts";
import { buildZip } from "../../src/archive/zip.ts";
import { providerReply } from "../../../test/provider-stream.ts";
import {
  agentAsksFirst,
  configureAi,
  isolateStorage,
  openAiSettings,
  openGameOptions,
  openWorkspaceAgent,
  screenText,
  settled,
  textHook,
  workspaceSaved,
} from "../engineProbe.ts";
import { open, start } from "../pictureWorkspaceShared.ts";
import { openRoomGenerationGame, walkInto } from "./roomGeneration.ts";
import {
  clickContextAction,
  clickPictureCell,
  focusWorkspaceGame,
  focusWorkspaceLogic,
  runningWorkspaceDocument,
  workspaceDocumentEnd,
  replaceWorkspaceDocument,
  workspaceDocument,
} from "../workspaceShared.ts";

/** Original project screenshots from the real app with the deterministic stub provider. */
async function shot(page: Page, name: string, pointer: "rest" | "keep" = "rest"): Promise<void> {
  // Nothing hovers: the pointer rests in the status bar's corner.
  if (pointer === "rest") await page.mouse.move(1439, 899);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  await page.screenshot({
    path: test.info().outputPath(`${name}.png`),
    scale: "css",
    animations: "disabled",
    caret: "hide",
  });
}

test.beforeEach(async ({ page }) => {
  await isolateStorage(page);
  // Only the catalog and the stored fixtures: no games from a local games/ folder.
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  // The shipped display: square-pixel test mode off, 4:3 like a monitor of the day.
  await page.addInitScript(() => localStorage.setItem("monotio_agi.originalAspect", "on"));
});

async function starter(page: Page): Promise<void> {
  await agentAsksFirst(page);
  await page.goto("/");
  await configureAi(page, { provider: "stub" });
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("My adventure");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await settled(page);
}

/** Build a sheet from Starter's original hero, with gaps for frame detection. */
function egoSheet(): Buffer {
  const cels = createStarterProject("starter").sources.views.get(0)!.loops[0]!.cels!;
  const height = Math.max(...cels.map((cel) => cel.height)) + 8;
  const width = cels.reduce((sum, cel) => sum + cel.width * 2 + 8, 0);
  const rgba = new Uint8Array(width * height * 4);
  let left = 4;
  for (const cel of cels) {
    for (let y = 0; y < cel.height; y++)
      for (let x = 0; x < cel.width; x++) {
        const colour = cel.pixels[y * cel.width + x]!;
        if (colour === (cel.transparentColor ?? 0)) continue;
        const rgb = EGA_RGB[colour]!;
        for (let dx = 0; dx < 2; dx++)
          rgba.set([...rgb, 255], ((y + 4) * width + left + x * 2 + dx) * 4);
      }
    left += cel.width * 2 + 8;
  }
  return Buffer.from(encodePngRgba(width, height, rgba));
}

test("home-1.2", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("catalog-play-adventure-department")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect
    .poll(() => page.evaluate(() => [...document.images].every((image) => image.complete)))
    .toBe(true);
  await shot(page, "home-1.2");
});

test("new-game-1.2", async ({ page }) => {
  await page.goto("/#create-adventure");
  await expect(page.getByTestId("local-create-kind-starter")).toBeVisible();
  await shot(page, "new-game-1.2");
});

test("play-crt-1.2", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("monotio_agi.crt", "on"));
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await settled(page);
  await shot(page, "play-crt-1.2");
});

test("workspace-picture-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  await shot(page, "workspace-picture-1.2");
});

test("logic-problems-1.2", async ({ page }) => {
  await starter(page);
  const source = await workspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(page, "logic:1", `${source}\nunknown.command();`, false);
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.getByTestId("workspace-problems")).toContainText("unknown.command");
  // Problems is its own tab; the LOGIC tab shows the marked line.
  await page.getByTestId("project-tab-logic:1").click();
  await focusWorkspaceLogic(page);
  await workspaceDocumentEnd(page);
  await shot(page, "logic-problems-1.2");
});

test("view-cels-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-view:0").click();
  await page.getByRole("button", { name: "Make cels from an image", exact: true }).click();
  await page
    .getByTestId("image-file")
    .setInputFiles({ name: "starter-hero.png", mimeType: "image/png", buffer: egoSheet() });
  await expect(page.getByTestId("image-cel").first()).toBeVisible();
  await page.getByTestId("image-add-cels").click();
  await expect(page.getByTestId("image-status")).toContainText("Added");
  await workspaceSaved(page);
  await shot(page, "cels-from-image-1.2");
  await page
    .getByTestId("image-reference")
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await expect(page.getByTestId("view-timeline")).toBeVisible();
  await shot(page, "view-editor-1.2");
});

test("words-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-words").click();
  await expect(page.getByTestId("workspace-words-editor")).toBeVisible();
  await page.getByLabel("A sentence a player might type").fill("look at the tree");
  await expect(page.getByTestId("sentence-parse")).toContainText("look");
  await shot(page, "words-1.2");
});

test("sound-grid-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-sound:1").click();
  await expect(page.getByTestId("workspace-sound")).toBeVisible();
  // Focus gives the grid the workspace while the game keeps running.
  await page.getByTestId("workspace-focus").click();
  await shot(page, "sound-grid-1.2");
});

test("agent-review-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:logic").click();
  await page.keyboard.press("ControlOrMeta+i");
  await page.getByTestId("agent-message").fill("Add a welcome sign");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("agent-review")).toBeVisible();
  await expect(page.getByTestId("agent-code-diff").locator(".line-insert").first()).toBeVisible();
  await expect(page.getByTestId("agent-art-review").locator("img").last()).toBeVisible();
  await workspaceSaved(page);
  await shot(page, "agent-review-1.2");
});

test("history-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:logic").click();
  const source = await workspaceDocument(page, "logic:1");
  await replaceWorkspaceDocument(
    page,
    "logic:1",
    source.replace(/print\("[^"\n]*"\)/, 'print("Welcome to my adventure.")'),
  );
  await workspaceSaved(page);
  await page.getByTestId("workspace-saved").click();
  await expect(page.getByTestId("workspace-history")).toBeVisible();
  await page.getByLabel("Version name", { exact: true }).fill("Opening message");
  await page.getByRole("button", { name: "Name this version", exact: true }).click();
  await expect(page.getByLabel("Version name", { exact: true })).toHaveValue("");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const session = (
          window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
        ).__AGI_PROJECT__.getSession();
        const history = session.capture().history;
        return history.tags["Opening message"] === history.cursor;
      }),
    )
    .toBe(true);
  await workspaceSaved(page);
  await shot(page, "history-1.2");
});

test("blank-start-1.2", async ({ page }) => {
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("My game");
  await page.getByTestId("local-create-kind-blank").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  const stage = page.getByTestId("empty-project-stage");
  await expect(stage.getByText("Nothing to play yet.", { exact: true })).toBeVisible();
  await expect(page.getByTestId("empty-add-room")).toBeVisible();
  await shot(page, "blank-start-1.2");
});

test("agent-drawer-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  await openWorkspaceAgent(page);
  await expect(page.getByTestId("workspace-agent-panel")).toBeVisible();
  await expect(page.getByTestId("agent-message")).toBeFocused();
  await studio.getByRole("group", { name: /^Canvas/ }).focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(page.getByTestId("agent-context-chip")).toContainText("PICTURE 1 ·");
  await page.getByTestId("agent-message").fill("Make the sun lower, as if it were evening");
  await shot(page, "agent-drawer-1.2");
});

test("picture-line-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  await page.getByTestId("workspace-focus").click();
  await studio.locator('button[data-tool="line"]').click();
  await studio.locator('.workspace-palette__choices button[data-colour="15"]').click();
  for (const [x, y] of [
    [22, 150],
    [48, 128],
    [80, 122],
    [112, 128],
  ] as const)
    await clickPictureCell(studio, x, y);
  const path = page.getByTestId("workspace-context").getByTestId("studio-path");
  await expect(path).toContainText("Line · 4 points");
  // The next segment follows the pointer until Done.
  const pane = studio.locator(".studio-pane").last();
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + (138.5 * box.width) / 160, box.y + (150.5 * box.height) / 168);
  await shot(page, "picture-line-1.2", "keep");
});

test("launch-menu-1.2", async ({ page }) => {
  await start(page);
  await workspaceSaved(page);
  await open(page, "part-room:1:logic");
  await page.getByTestId("workspace-update-menu").click();
  await page.getByRole("menuitem", { name: "New launch…" }).click();
  const name = page.getByTestId("launch-name-input");
  await expect(name).toBeVisible();
  await page.getByTestId("launch-add-row-menu").click();
  await page.getByRole("menuitem", { name: "Came from" }).click();
  await expect(page.getByTestId("launch-row-came-from")).toBeVisible();
  await page.getByTestId("launch-came-from-room").selectOption("8");
  await page.getByTestId("launch-add-row-menu").click();
  await page.getByRole("menuitem", { name: "Flag" }).click();
  await expect(page.getByTestId("launch-row-flag")).toBeVisible();
  await page.getByTestId("launch-flag-select").selectOption("204");
  await page.getByTestId("launch-flag-toggle").click();
  await page.getByTestId("launch-add-row-menu").click();
  await page.getByRole("menuitem", { name: "Same random each time" }).click();
  await expect(page.getByTestId("launch-row-seed")).toBeVisible();
  await page.getByTestId("launch-select-for-run").click();
  await expect(page.getByTestId("launch-selected-badge")).toBeVisible();
  // The name goes in last, once the project holds every row: an edit made
  // before the previous one lands can bring back "Launch 1".
  await expect.poll(() => launchNames(page)).toEqual(["Launch 1"]);
  await name.fill("Back from the garden");
  await name.press("Tab");
  await expect.poll(() => launchNames(page)).toEqual(["Back from the garden"]);
  await workspaceSaved(page);
  await page.getByTestId("workspace-update-menu").click();
  await expect(page.getByRole("menuitem", { name: "Carry over" })).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Back from the garden", exact: true }),
  ).toBeVisible();
  await shot(page, "launch-menu-1.2", "keep");
});

/** The pictures of docs/first-game.md, made by doing what the guide says up to its fifth part. */
test("first-game-1.3", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const guideShot = async (name: string) => {
    await page.mouse.move(1279, 719);
    await page.screenshot({
      path: test.info().outputPath(`${name}.png`),
      scale: "css",
      animations: "disabled",
      caret: "hide",
    });
  };
  const action = page.getByTestId("workspace-update");
  const update = async () => {
    await workspaceSaved(page);
    await expect(action).toHaveText(/^\s*Update\s*$/);
    await action.click();
    await expect(page.getByTestId("workspace-updated")).toBeVisible();
    await workspaceSaved(page);
  };
  const inRoom = (room: number) =>
    expect.poll(async () => (await textHook(page)).room, { timeout: 20_000 }).toBe(room);

  // 1. Start the game.
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await page.locator(".local-create").getByRole("textbox").fill("The Red Door");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await inRoom(1);
  await settled(page);

  // 2. Change the picture.
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio").filter({ visible: true });
  await expect(studio).toBeVisible();
  const pane = studio.locator(".studio-pane").last();
  const drag = async (from: readonly [number, number], to: readonly [number, number]) => {
    const box = (await pane.boundingBox())!;
    const at = ([x, y]: readonly [number, number]) =>
      [box.x + ((x + 0.5) * box.width) / 160, box.y + ((y + 0.5) * box.height) / 168] as const;
    await page.mouse.move(...at(from));
    await page.mouse.down();
    await page.mouse.move(...at(to), { steps: 8 });
    await page.mouse.up();
  };
  await clickPictureCell(studio, 147, 14);
  await expect(page.getByTestId("selection-name")).toHaveText("Sun");
  await drag([147, 14], [20, 14]);
  await workspaceSaved(page);
  await expect(action).toHaveText(/^\s*Update\s*$/);
  await guideShot("first-game-sun-1.3");
  await update();

  // 3. Draw a second room.
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  await page.getByTestId("room-rename-input").fill("Garden");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { selected: true })).toContainText("PICTURE 2");
  const colour = (index: number) =>
    studio.locator(`.workspace-palette__choices button[data-colour="${index}"]`).click();
  await studio.locator('button[data-tool="line"]').click();
  await clickPictureCell(studio, 0, 70);
  await clickPictureCell(studio, 159, 70);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await studio.locator('button[data-tool="fill"]').click();
  await colour(9);
  await clickPictureCell(studio, 80, 30);
  await colour(10);
  await clickPictureCell(studio, 80, 120);
  await studio.locator('button[data-tool="rect"]').click();
  await studio.getByTestId("studio-tool-filled").check();
  await colour(6);
  await drag([112, 108], [124, 119]);
  await workspaceSaved(page);
  await guideShot("first-game-garden-1.3");
  const form = page.getByTestId("workspace-guided-form");
  await clickContextAction(page, "room-action-place-ego");
  await form.getByRole("button", { name: "Place hero", exact: true }).click();
  await expect(form).toBeHidden();
  await update();
  await inRoom(2);

  // 4. Join the two rooms.
  for (const [room, edge, destination] of [
    [1, 0.96, "Garden"],
    [2, 0.01, "Meadow"],
  ] as const) {
    await page.getByTestId(`part-room:${room}:logic`).click();
    await clickContextAction(page, "room-action-door");
    const overlay = page.getByTestId("guided-placement");
    await expect(overlay).toBeVisible();
    const game = (await overlay.boundingBox())!;
    await page.mouse.move(game.x + game.width * edge, game.y + game.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(game.x + game.width * (edge + 0.03), game.y + game.height * 0.95, {
      steps: 6,
    });
    await page.mouse.up();
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    await form.getByRole("button", { name: new RegExp(destination) }).click();
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();
  }
  await update();

  // 5. Hide a key.
  await page.getByRole("button", { name: "Add an object", exact: true }).click();
  await page.keyboard.type("key");
  const objects = page.getByTestId("workspace-table-editor").filter({ visible: true });
  await objects.getByRole("combobox").selectOption({ label: "Garden · Room 2" });
  await page.getByTestId("project-tab-logic:2").click();
  for (const [command, answer] of [
    ["look", "A quiet garden. A brown flower pot stands in the grass."],
    ["look pot", "Something shiny is under the pot. It is a key!"],
    ["get key", "You lift the pot and take the key."],
  ] as const) {
    await clickContextAction(page, "room-action-response");
    await form.getByLabel("When the player types…", { exact: true }).fill(command);
    await form.getByLabel("The game says…", { exact: true }).fill(answer);
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();
  }
  // The middle of the short line is past its text, so the cursor lands at its end.
  await page
    .locator(".view-line")
    .filter({ hasText: /said\("get",\s"key"\)/, visible: true })
    .click();
  await page.keyboard.press("Enter");
  await page.keyboard.type("get(i0);");
  await page.keyboard.press("Escape");
  await update();
  await focusWorkspaceGame(page);
  for (const [command, answer] of [
    ["look", "A quiet garden."],
    ["look pot", "Something shiny"],
    ["get key", "You lift the pot"],
  ] as const) {
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await screenText(page)).replace(/[#\s]+/g, " "))
      .toContain(answer);
    if (command === "get key") break;
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  }
  await workspaceSaved(page);
  await guideShot("first-game-key-1.3");
});

/** The names of room 1's Launches in the working project. */
function launchNames(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const session = (
      window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } }
    ).__AGI_PROJECT__.getSession();
    const world = session.workingSnapshot().read("world")?.content;
    if (typeof world !== "string") return [];
    const launches = (
      JSON.parse(world) as {
        launches?: Record<string, { entries: { name: string; seed?: number }[] }>;
      }
    ).launches;
    return (launches?.["1"]?.entries ?? []).map((entry) =>
      entry.seed === undefined ? `${entry.name} (no seed yet)` : entry.name,
    );
  });
}

test("action-states-1.2", async ({ page }) => {
  await start(page);
  await workspaceSaved(page);
  const action = page.getByTestId("workspace-update");
  const bar = page.getByRole("banner");
  const crops: { label: string; png: Buffer }[] = [];
  const crop = async (label: string) => {
    await page.mouse.move(1439, 899);
    const box = (await bar.boundingBox())!;
    crops.push({
      label,
      png: await page.screenshot({
        clip: { x: 500, y: box.y, width: 940, height: box.height },
        scale: "css",
        animations: "disabled",
        caret: "hide",
      }),
    });
  };
  await open(page, "part-room:1:logic");
  await focusWorkspaceLogic(page);
  await expect(action).toHaveAccessibleName("Restart Home");
  await crop("Restart Home · the game is in Home and up to date");
  await open(page, "part-room:8:logic");
  await expect(action).toHaveAccessibleName("Play Garden");
  await crop("Play Garden · you are editing Garden while the game is in Home");
  const source = await runningWorkspaceDocument(page, "logic:8");
  await focusWorkspaceLogic(page);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(
    source.replace("accept.input();", 'accept.input(); print("The garden gate creaks.");'),
  );
  await page.keyboard.press("Escape");
  await workspaceSaved(page);
  await expect(action).toHaveAccessibleName("Update and play Garden");
  await crop("Update · an edit is waiting for the game");
  // One image: the three bars stacked, each with its state named underneath.
  await page.setContent(
    `<body style="margin:0;background:#0e1b1d"><div id="states" style="display:inline-block;padding:20px 0 4px;font:500 18px/1.3 system-ui,sans-serif;color:#cfe0dd">${crops
      .map(
        ({ label, png }) =>
          `<figure style="margin:0 0 18px"><img style="display:block;width:940px" src="data:image/png;base64,${png.toString("base64")}"><figcaption style="padding:8px 24px 0">${label}</figcaption></figure>`,
      )
      .join("")}</div></body>`,
  );
  await page.locator("#states").screenshot({
    path: test.info().outputPath("action-states-1.2.png"),
    scale: "css",
  });
});

test("test-run-1.2", async ({ page }) => {
  await starter(page);
  const chip = page
    .getByTestId("workspace-game-bar")
    .getByRole("button", { name: "Test run", exact: true });
  await expect(chip).toBeVisible();
  await chip.focus();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await page.mouse.move(1439, 899);
  await page.screenshot({
    path: test.info().outputPath("test-run-1.2.png"),
    scale: "css",
    animations: "disabled",
    caret: "hide",
  });
});

test("room-setting-1.2", async ({ page }) => {
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  await page.getByTestId("workspace-more").click();
  await page.getByRole("menuitem", { name: "Details…", exact: true }).click();
  const details = page.getByTestId("workspace-game-details");
  await expect(details).toBeVisible();
  const setting = details.getByRole("switch", {
    name: "AI makes new rooms when the hero walks into one",
    exact: true,
  });
  await expect(setting).toBeVisible();
  await setting.click();
  await expect(setting).toHaveAttribute("aria-checked", "true");
  await shot(page, "room-setting-1.2");
});

test("room-generation-1.2", async ({ page }) => {
  const room = await openRoomGenerationGame(page);
  await walkInto(page);
  await expect(page.getByTestId("room-generation")).toBeVisible();
  await expect(page.getByTestId("room-generation-step")).toHaveText("Building the next room…");
  await shot(page, "room-generation-1.2");
  room.release();
});

const SHOWREEL_COURTYARD_PIC = [
  // Deep indigo twilight sky
  "vis 1",
  "rect 0,0 159,86",
  "fill 10,10",
  // Distant horizon hill
  "vis 2",
  "line 0,86 35,72 72,82 115,68 159,84 159,86 0,86",
  "fill 20,82",
  "fill 120,80",
  // Flagstone courtyard floor
  "vis 7",
  "rect 0,87 159,167",
  "fill 80,130",
  "vis 8",
  "line 0,104 159,104",
  "line 0,126 159,126",
  "line 0,150 159,150",
  "line 54,87 28,167",
  "line 106,87 132,167",
  // Castle keep and twin towers
  "vis 7",
  "rect 44,34 116,96",
  "fill 80,60",
  "rect 32,20 50,96",
  "fill 40,40",
  "rect 110,20 128,96",
  "fill 118,40",
  // Pennant roofs
  "vis 4",
  "polygon 30,20 41,6 52,20",
  "fill 41,15",
  "polygon 108,20 119,6 130,20",
  "fill 119,15",
  // Lit arched gate and windows
  "vis 0",
  "rect 70,64 90,96",
  "fill 80,80",
  "vis 14",
  "rect 37,32 45,42",
  "fill 41,36",
  "rect 115,32 123,42",
  "fill 119,36",
  "rect 76,42 84,52",
  "fill 80,46",
  // Glowing cyan moat trim
  "vis 11",
  "line 0,96 70,96",
  "line 90,96 159,96",
  "vis off",
  "pri 10",
  "rect 44,34 116,96",
  "fill 80,60",
  "end",
].join("\n");

const SHOWREEL_KNIGHT_VIEW = [
  "view",
  'description "Courtyard explorer"',
  "cel r0 8 12 0",
  "...EE...",
  "..EEEE..",
  "..BBBB..",
  ".BBBBBB.",
  ".B9999B.",
  "..9999..",
  "..9999..",
  "..9..9..",
  ".99..99.",
  ".9....9.",
  "77....77",
  "77....77",
  "endcel",
  "cel r1 copy r0",
  "row 9 ..9..9..",
  "row 10 ..7777..",
  "row 11 ..7..7..",
  "endcel",
  "loop 0 r0 r1",
  "loop 1 mirror 0",
  "loop 2 r0 r1",
  "loop 3 r0 r1",
  "endview",
].join("\n");

const SHOWREEL_LOGIC = [
  '#message 1 "Lantern light flickers across the castle courtyard."',
  "if (isset(new_room)) {",
  "  assignn(v40, 1);",
  "  load.pic(v40);",
  "  draw.pic(v40);",
  "  discard.pic(v40);",
  "  load.view(0);",
  "  animate.obj(o0);",
  "  set.view(o0, 0);",
  "  position(o0, 76, 134);",
  "  draw(o0);",
  "  show.pic();",
  "  accept.input();",
  "  print(m1);",
  "}",
  "return;",
].join("\n");

test("genesis-showreel-1.3", async ({ page }) => {
  let requests = 0;
  let releaseFinish!: () => void;
  const holdBeforeFinish = new Promise<void>((resolve) => {
    releaseFinish = resolve;
  });

  await page.route("**/api/openai/v1/responses", async (route) => {
    const reqNum = ++requests;
    if (reqNum === 2) await holdBeforeFinish;
    try {
      await route.fulfill(
        providerReply("openai", {
          id: `media-showreel-${reqNum}`,
          usage: { input_tokens: 1400, output_tokens: 420 },
          output:
            reqNum === 1
              ? [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Drawing Castle Courtyard." }],
                  },
                  {
                    type: "function_call",
                    call_id: "plan-1",
                    name: "update_plan",
                    arguments: JSON.stringify({
                      rooms: [
                        {
                          num: 1,
                          title: "Castle Courtyard",
                          description: "Flagstone courtyard before the keep",
                          exits: [{ name: "north", room: 2 }],
                        },
                        {
                          num: 2,
                          title: "Moat Bridge",
                          description: "Timber bridge over glowing water",
                          exits: [{ name: "south", room: 1 }],
                        },
                        {
                          num: 3,
                          title: "Tower Archive",
                          description: "Shelves of dusty scrolls",
                          exits: [],
                        },
                      ],
                      facts: [],
                      quests: [],
                    }),
                  },
                  {
                    type: "function_call",
                    call_id: "pic-1",
                    name: "write_picture",
                    arguments: JSON.stringify({ room: 1, source: SHOWREEL_COURTYARD_PIC }),
                  },
                  {
                    type: "function_call",
                    call_id: "view-0",
                    name: "write_view",
                    arguments: JSON.stringify({ num: 0, source: SHOWREEL_KNIGHT_VIEW }),
                  },
                  {
                    type: "function_call",
                    call_id: "logic-1",
                    name: "write_logic",
                    arguments: JSON.stringify({ room: 1, source: SHOWREEL_LOGIC }),
                  },
                  {
                    type: "function_call",
                    call_id: "music-1",
                    name: "write_music",
                    arguments: JSON.stringify({
                      num: 1,
                      tempo: 132,
                      tracks: [
                        {
                          channel: "melody",
                          volume: 13,
                          events: [
                            { note: "C5", beats: 0.5, repeat: 1 },
                            { note: "E5", beats: 0.5, repeat: 1 },
                            { note: "G5", beats: 1, repeat: 1 },
                          ],
                        },
                      ],
                    }),
                  },
                ]
              : [
                  {
                    type: "function_call",
                    call_id: "fin-1",
                    name: "finish",
                    arguments: JSON.stringify({ summary: "Castle Courtyard ready." }),
                  },
                ],
        }),
      );
    } catch {
      // Closed when test ends.
    }
  });

  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "sk-test-media-key" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-ai").click();
  await page.getByTestId("template-custom").click();
  await page.getByTestId("local-create-title").fill("Castle Courtyard");
  await page.getByTestId("custom-adventure-input").fill("A lantern-lit castle courtyard");
  await page.getByRole("button", { name: "Create with AI", exact: true }).click();

  const showreel = page.getByTestId("genesis-showreel");
  await expect(showreel).toBeVisible();
  await expect(page.getByTestId("genesis-cast-view-0")).toBeVisible();
  await expect(page.getByTestId("genesis-sound-toggle")).toBeVisible();
  // Let the live stroke/fill replay draw the courtyard before capturing.
  await page.waitForTimeout(2600);
  await shot(page, "genesis-showreel-1.3");
  releaseFinish();
});

test("ai-settings-1.3", async ({ page }) => {
  await page.goto("/");
  await openAiSettings(page);
  const dialog = page.getByTestId("ai-settings-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("provider-select").selectOption("gemini");
  await dialog.getByTestId("image-provider-select").selectOption("gemini");
  await shot(page, "ai-settings-1.3");
});

test("save-files-1.3", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await settled(page);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-save-files").click();
  const dialog = page.getByTestId("save-files-dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("sav-description").fill("Department lobby");
  await shot(page, "save-files-1.3");
});

test("play-fullscreen-1.3", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("monotio_agi.crtAmount", "0");
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await settled(page);
  await expect(page.getByTestId("fullscreen")).toBeVisible();
  await shot(page, "play-fullscreen-1.3");
});

test("download-exits-1.3", async ({ page }) => {
  const game = createContainer();
  game.putResource("picture", 1, compilePictureSource(SHOWREEL_COURTYARD_PIC).bytes);
  game.putResource(
    "logic",
    0,
    assembleLogic("if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;", {
      dictionary: new Map(),
    }).payload,
  );
  game.putResource(
    "logic",
    1,
    assembleLogic(
      "if (isset(f5)) { assignn(v40, 1); load.pic(v40); draw.pic(v40); discard.pic(v40); show.pic(); accept.input(); } if (equaln(v2, 2)) { new.room(4); } return;",
      { dictionary: new Map() },
    ).payload,
  );
  const unfinishedZip = Buffer.from(
    buildZip(
      [...game.files]
        .map(([name, data]) => ({ name, data }))
        .concat([{ name: "WORDS.TOK", data: new Uint8Array(52) }]),
    ),
  );
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "Castle Courtyard.zip",
    mimeType: "application/zip",
    buffer: unfinishedZip,
  });
  await page.getByTestId("btn-resume-cached").click();
  await expect(page.getByTestId("settings-menu")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await settled(page);
  await openGameOptions(page, "settings-menu");
  await page.getByTestId("btn-download-game").click();
  const dialog = page.getByTestId("settings-download-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("export-work-in-progress")).toContainText("Room 4");
  await shot(page, "download-exits-1.3");
});

test.describe("phone-touch-keys-1.3", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone-touch-keys-1.3", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("catalog-play-adventure-department").tap();
    await expect.poll(async () => (await textHook(page)).room).toBe(1);
    await settled(page);
    const pad = page.getByTestId("touch-controls");
    await expect(pad).toBeVisible();
    await pad.getByText("Keys", { exact: true }).tap();
    await expect(
      pad.getByRole("button", { name: "F1", exact: true }).locator(".key-caption"),
    ).toBeVisible();
    await shot(page, "phone-touch-keys-1.3", "keep");
  });
});
