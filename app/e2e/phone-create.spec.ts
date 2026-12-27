import type { Locator, Page } from "@playwright/test";
import { DEADLINES } from "./deadlines.ts";
import {
  editFromCard,
  enterCreateMode,
  isolateStorage,
  savedGameCard,
  waitForRoom,
  workspaceSaved,
} from "./engineProbe.ts";
import { expect, test } from "./test.ts";

/**
 * Create on a phone shows what somebody makes: the picture, the cel, the notes or the code start
 * under two rows, and what a thumb uses all the time is in sight below it. Nothing is lost for it:
 * every action has a place on the screen or in the ⋯ menu.
 */
test.use({ hasTouch: true, isMobile: true });

/** A phone with its whole screen, and one whose browser shows its own bars. */
const UPRIGHT = [
  { width: 390, height: 844 },
  { width: 390, height: 664 },
] as const;
const SIDEWAYS = { width: 844, height: 390 } as const;
/** The game's row and the tabs' row, with a little air. */
const TOP = 110;
/** A fingertip, and the least a colour may be to hit one beside sixteen others. */
const FINGER = 44;

async function openStarter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-starter").tap();
  await page.getByRole("button", { name: "Start building", exact: true }).tap();
  await waitForRoom(page, 1, { coldBoot: true });
  await enterCreateMode(page);
  await workspaceSaved(page);
}

/** Open a part from the list and answer the thing it is about. */
async function openPart(page: Page, part: string, shows: string): Promise<Locator> {
  const row = page.getByTestId(`part-${part}`);
  if (!(await row.isVisible())) await page.getByTestId("workspace-parts").tap();
  await row.tap();
  const made = page.getByTestId("workspace-editor").locator(shows).filter({ visible: true });
  await expect(made.first()).toBeVisible({ timeout: DEADLINES.editor });
  return made.first();
}

/** Where `made` starts, and the part of the screen it takes, once the layout has settled. */
async function place(page: Page, made: Locator) {
  await page.evaluate(() => document.fonts.ready);
  return made.evaluate((element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const across = Math.min(right, innerWidth) - Math.max(left, 0);
    const down = Math.min(bottom, innerHeight) - Math.max(top, 0);
    return { top, across, share: (across * down) / (innerWidth * innerHeight) };
  });
}

/** Each control lies wholly on the screen and is as large as a fingertip, or as `least` says. */
async function inReach(controls: Locator, least = { width: FINGER, height: FINGER }) {
  for (const control of await controls.all()) {
    const name = (await control.getAttribute("aria-label")) ?? (await control.innerText());
    await expect(control, name).toBeInViewport({ ratio: 1 });
    const box = (await control.boundingBox())!;
    expect
      .soft(Math.round(box.width), `${name} is wide enough`)
      .toBeGreaterThanOrEqual(least.width);
    expect
      .soft(Math.round(box.height), `${name} is tall enough`)
      .toBeGreaterThanOrEqual(least.height);
  }
}

/** Add › Door on the open LOGIC, up to the box to draw over the running game. */
async function drawDoor(page: Page): Promise<Locator> {
  await openPart(page, "room:1:logic", ".monaco-editor");
  await page.getByTestId("room-actions-menu").tap();
  await page.getByRole("menuitem", { name: "Door", exact: true }).tap();
  const overlay = page.getByTestId("guided-placement");
  await expect(overlay).toBeVisible();
  return overlay;
}

const bar = (page: Page) => page.getByRole("navigation", { name: "App options" });

for (const size of UPRIGHT)
  test.describe(`${size.width}×${size.height}${size === UPRIGHT[0] ? " @phone" : ""}`, () => {
    test.use({ viewport: size });

    test("the picture, the cel and the notes start near the top with the tools under them", async ({
      page,
    }) => {
      await openStarter(page);
      const picture = await openPart(page, "room:1:picture:1", ".studio-pane__pixels");
      await expect.poll(async () => (await place(page, picture)).across).toBeGreaterThan(388);
      const pictured = await place(page, picture);
      expect(pictured.top).toBeLessThanOrEqual(TOP);
      expect(pictured.share).toBeGreaterThanOrEqual(0.24);
      const studio = page.getByTestId("picture-studio");
      const tools = studio.getByRole("toolbar", { name: "Tools" }).getByRole("button");
      const colours = studio.getByRole("radiogroup", { name: "Palette" }).getByRole("radio");
      const colour = { width: 28, height: FINGER };
      await expect(tools).toHaveCount(10);
      await expect(colours).toHaveCount(17);
      await inReach(tools);
      await inReach(colours, colour);
      for (const name of ["Undo", "Redo", "Agent", "Parts"])
        await inReach(bar(page).getByRole("button", { name, exact: true }));
      const views = page.getByRole("group", { name: "Workspace view" });
      await inReach(views.getByRole("button", { name: "Game", exact: true }));

      const cel = await openPart(page, "view:0", ".view-studio__stage");
      expect((await place(page, cel)).top).toBeLessThanOrEqual(TOP);
      expect((await place(page, cel)).across).toBe(size.width);
      const view = page.getByTestId("view-studio");
      const viewTools = view.getByRole("toolbar", { name: "Tools" }).getByRole("button");
      await expect(viewTools).toHaveCount(9);
      await inReach(viewTools, { width: 43, height: FINGER });
      await inReach(view.getByTestId("view-palette").getByRole("radio"));

      const notes = await openPart(page, "sound:1", '[data-testid="sound-grid"]');
      expect((await place(page, notes)).top).toBeLessThanOrEqual(TOP);
    });

    test("LOGIC keeps its code in sight above an open keyboard", async ({ page }) => {
      await openStarter(page);
      const code = await openPart(page, "room:1:logic", ".monaco-editor");
      expect((await place(page, code)).top).toBeLessThanOrEqual(TOP);
      await code.locator(".view-line").nth(2).tap();
      await page.setViewportSize({ width: size.width, height: 460 });
      const undo = page.getByTestId("workspace-undo");
      await expect(undo).toBeInViewport({ ratio: 1 });
      await expect.poll(async () => (await place(page, code)).share).toBeGreaterThanOrEqual(0.4);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(460);
    });
  });

test.describe("844×390 @phone", () => {
  test.use({ viewport: SIDEWAYS });

  test("sideways the picture stands between its tools and its colours, as tall as the screen allows", async ({
    page,
  }) => {
    await openStarter(page);
    const picture = await openPart(page, "room:1:picture:1", ".studio-pane__pixels");
    await expect.poll(async () => (await place(page, picture)).share).toBeGreaterThanOrEqual(0.25);
    expect((await place(page, picture)).top).toBeLessThanOrEqual(TOP + 20);
    const studio = page.getByTestId("picture-studio");
    await inReach(studio.getByRole("toolbar", { name: "Tools" }).getByRole("button"));
    await inReach(bar(page).getByRole("button", { name: "Undo", exact: true }));
    for (const [part, shows] of [
      ["view:0", ".view-studio__stage"],
      ["room:1:logic", ".monaco-editor"],
      ["sound:1", '[data-testid="sound-grid"]'],
    ] as const) {
      const made = await openPart(page, part, shows);
      expect.soft((await place(page, made)).top, part).toBeLessThanOrEqual(TOP + 40);
      expect.soft((await place(page, made)).share, part).toBeGreaterThanOrEqual(0.3);
    }
    await page.getByRole("button", { name: "Game", exact: true }).tap();
    await expect(page.locator(".game-surface:visible").first()).toBeInViewport();
    await expect(page.getByTestId("workspace-editor")).toBeHidden();
  });
});

for (const size of [UPRIGHT[0], SIDEWAYS])
  test.describe(`${size.width}×${size.height} @phone`, () => {
    test.use({ viewport: size });

    test("Create shows the parts to choose from while none is open", async ({ page }) => {
      await openStarter(page);
      const parts = page.getByTestId("parts-list");
      const toggle = page.getByTestId("workspace-parts");
      await expect(parts).toBeVisible();
      await page.getByTestId("part-notes").tap();
      await expect(page.getByLabel("Game notes", { exact: true })).toBeVisible();
      await expect(parts).toBeHidden();
      // It does not come back over an open part.
      await page.getByRole("button", { name: "Game", exact: true }).tap();
      await expect(parts).toBeHidden();
      await page.reload();
      await expect(page.getByLabel("Game notes", { exact: true })).toBeVisible();
      await expect(parts).toBeHidden();
      await page.getByTestId("project-tab-close-notes").tap();
      await expect(parts).toBeVisible();
      // Put away, it leaves the game in sight.
      await toggle.tap();
      await expect(parts).toBeHidden();
      await expect(page.locator(".game-surface:visible").first()).toBeInViewport();
    });

    if (size === UPRIGHT[0])
      test("Parts stays open when tapped before the editor loads", async ({ page }) => {
        await openStarter(page);
        await page.getByTestId("part-notes").tap();
        await expect(page.getByLabel("Game notes", { exact: true })).toBeVisible();
        await page.goto("/");

        const requested = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        await page.route("**/CreateWorkspace.vue*", async (route) => {
          requested.resolve();
          await release.promise;
          await route.continue();
        });

        try {
          await editFromCard(page, savedGameCard(page, "My adventure"));
          await waitForRoom(page, 1, { coldBoot: true });
          await requested.promise;
          const toggle = page.getByTestId("workspace-parts");
          await expect(toggle).toBeVisible();
          await expect(toggle).toHaveAttribute("aria-pressed", "false");
          await toggle.tap();
          await expect(toggle).toHaveAttribute("aria-pressed", "true");
        } finally {
          release.resolve();
        }

        const parts = page.getByTestId("parts-list");
        await expect(parts).toBeVisible({ timeout: DEADLINES.editor });
        await expect(page.getByTestId("workspace-parts")).toHaveAttribute("aria-pressed", "true");
        await page.screenshot({ path: test.info().outputPath("phone-parts-stays-open.png") });
        // Choosing a part still closes the list and shows the editor.
        await page.getByTestId("part-room:1:logic").tap();
        await expect(parts).toBeHidden();
        await expect(
          page.getByTestId("workspace-editor").locator(".monaco-editor").filter({ visible: true }),
        ).toBeVisible({ timeout: DEADLINES.editor });
      });

    test("a door is drawn from the picture's bottom edge, with Done and Cancel under it", async ({
      page,
    }) => {
      await openStarter(page);
      const overlay = await drawDoor(page);
      const done = overlay.getByRole("button", { name: "Done", exact: true });
      await inReach(done);
      await inReach(overlay.getByRole("button", { name: "Cancel", exact: true }));
      // The picture is 160 by 168 cells, one text row down on a screen of 200 lines. WebKit tells
      // the page whole pixels only, so a press lands on the first whole pixel of its cell.
      const game = (await overlay.boundingBox())!;
      const at = (x: number, y: number) =>
        [
          Math.ceil(game.x + (x * game.width) / 160),
          Math.ceil(game.y + ((y + 8) * game.height) / 200),
        ] as const;
      await page.mouse.move(...at(60, 167));
      await page.mouse.down();
      await page.mouse.move(...at(100, 160), { steps: 4 });
      await page.mouse.up();
      await done.tap();
      const form = page.getByTestId("workspace-guided-form");
      await form.getByText("Exact numbers", { exact: true }).tap();
      for (const [label, cell] of [
        ["X", "60"],
        ["Y", "160"],
        ["Right", "100"],
        ["Bottom", "167"],
      ] as const)
        await expect.soft(form.getByLabel(label, { exact: true }), label).toHaveValue(cell);
    });
  });

test.describe("every action", () => {
  test.use({ viewport: UPRIGHT[0] });

  test("has a place on a phone: on the screen, or one press away in a menu", async ({ page }) => {
    await openStarter(page);
    await openPart(page, "room:1:picture:1", ".studio-pane__pixels");
    const seen = (scope: Locator) =>
      scope
        .getByRole("button")
        .or(scope.getByRole("radio"))
        .filter({ visible: true })
        .evaluateAll((controls) =>
          controls.map(
            (control) => control.getAttribute("aria-label") ?? control.textContent!.trim(),
          ),
        );
    const header = await seen(bar(page));
    for (const name of [
      ...["Back to library", "Saved", "Launch options", "Play", "Create", "Parts", "Undo", "Redo"],
      ...["Agent", "World map", "Save or restore", "Help", "Settings"],
    ])
      expect.soft(header, "the game's bar").toContain(name);
    const editor = await seen(page.getByTestId("workspace-editor"));
    for (const name of [
      ...["More actions", "Add", "Trace an image", "Generate", "Visual", "Priority"],
      ...["Items", "Inspector", "Views", "Zoom out", "Zoom in", "Zoom to fit"],
      ...["First", "Earlier shape", "Later shape", "Back to the end"],
    ])
      expect.soft(editor, "the editor").toContain(name);
    await page.getByTestId("workspace-more").tap();
    for (const name of ["Change number…", "Keyboard shortcuts", "Details…", "History"])
      await expect.soft(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
    await page.getByRole("menuitem", { name: "Keyboard shortcuts", exact: true }).tap();
    await expect(page.getByTestId("studio-key-sheet")).toBeVisible();
    await page.keyboard.press("Escape");
    // The save state is a small word by the game's name, and still opens History.
    await page.getByTestId("workspace-saved").tap();
    await expect(page.getByRole("complementary", { name: "History" })).toBeVisible();
  });

  test("in Play the game keeps its name beside changes that wait, in the same two rows", async ({
    page,
  }) => {
    await openStarter(page);
    const play = page.getByRole("radio", { name: "Play", exact: true });
    await play.tap();
    const height = (await page.locator(".play-bar").boundingBox())!.height;
    await page.getByRole("radio", { name: "Create", exact: true }).tap();
    await page.getByRole("button", { name: "Add an object", exact: true }).tap();
    const waiting = page.getByTestId("workspace-pending");
    await expect(waiting).toBeVisible();
    await play.tap();
    await expect(waiting).toBeVisible();
    const update = page.getByTestId("workspace-update");
    await expect(update).toBeVisible();
    const title = bar(page).getByRole("heading", { name: "My adventure" });
    expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(72);
    expect((await page.locator(".play-bar").boundingBox())!.height).toBe(height);
    // A narrow phone shows the whole word too.
    await page.setViewportSize({ width: 360, height: 740 });
    const word = update.getByText("Update", { exact: true });
    await expect(word).toBeVisible();
    expect(await word.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });

  test("a long launch name leaves the game its own name", async ({ page }) => {
    await openStarter(page);
    await openPart(page, "room:1:logic", ".monaco-editor");
    await page.getByTestId("workspace-update-menu").tap();
    await page.getByRole("menuitem", { name: "New launch…" }).tap();
    await page.getByTestId("launch-name-input").fill("At the gate with the lantern lit");
    await page.getByTestId("launch-name-input").press("Tab");
    const choose = page.getByTestId("launch-select-for-run");
    if (await choose.isVisible()) await choose.tap();
    await expect(page.getByTestId("workspace-update")).toHaveAccessibleName(/lantern lit/);
    const title = bar(page).getByRole("heading", { name: "My adventure" });
    expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(72);
  });
});
