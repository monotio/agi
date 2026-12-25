import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { enterCreateMode, enterPlayMode, isolateStorage, waitForRoom } from "./engineProbe.ts";
import { pageAudit } from "./pageAudit.ts";
import { expect, test } from "./test.ts";

async function openStarter(page: Page, title?: string): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  if (title)
    await page
      .getByTestId("create-adventure-disclosure")
      .getByLabel("Name", { exact: true })
      .fill(title);
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await waitForRoom(page, 1, { coldBoot: true });
}

async function openSound(page: Page) {
  await openStarter(page);
  await page.getByTestId("part-sound:1").click();
  const sound = page.getByTestId("workspace-sound").filter({ visible: true });
  await expect(sound).toBeVisible();
  return sound;
}

async function auditSound(page: Page, view: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .include('[data-testid="workspace-sound"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect.soft(violations, view).toEqual([]);
}

/** What the audit reads as a fault and is meant. */
const MEANT = [
  // A pointer picks a mark through the timeline, which is as high as any control.
  /^target-size: .*\.transport-marker/,
  // The game's name for a key is a caption under it, which screen readers read as its description.
  /^label-content-name-mismatch: button\[aria-label="Esc"\]$/,
];

// editor-reach.spec.ts audits the page with each editor of Create open.
for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const)
  test.describe(`at ${width}×${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width === 390 });

    test("Home, a new game, Play and Create pass the accessibility audit", async ({ page }) => {
      const audit = async (screen: string) => {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: test.info().outputPath(`${screen}.png`), scale: "css" });
        const findings = (await pageAudit(page)).filter(
          (line) => !MEANT.some((meant) => meant.test(line)),
        );
        expect.soft(findings, screen).toEqual([]);
      };
      await isolateStorage(page);
      await page.goto("/");
      await expect(page.getByTestId("game-zip-drop")).toBeVisible();
      await audit("Home");
      await page.goto("/#create-adventure");
      await expect(page.getByTestId("local-create-kind-starter")).toBeVisible();
      await audit("New game");
      await page.getByTestId("local-create-kind-starter").click();
      await page.getByRole("button", { name: "Start building", exact: true }).click();
      await waitForRoom(page, 1, { coldBoot: true });
      await enterCreateMode(page);
      await audit("Create");
      await enterPlayMode(page);
      // The room just entered is a mark on the timeline.
      const marks = page.getByRole("group", { name: "Marks on the timeline", exact: true });
      await expect(marks.getByRole("button").first()).toBeAttached();
      await audit("Play");
    });
  });

test("the tab of a new part is spoken as it reads", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openStarter(page);
  await page
    .getByTestId("parts-list")
    .getByRole("button", { name: "Add a room", exact: true })
    .click();
  await page.getByTestId("room-rename-input").press("Enter");
  const tab = page.getByTestId("project-tab-picture:2");
  await expect(tab).toHaveText(/PICTURE 2\s+Draft/);
  await expect(tab).toHaveAccessibleName("PICTURE 2, Draft");
  const findings = (await pageAudit(page)).filter((line) => line.includes("project-tabs"));
  expect(findings).toEqual([]);
});

test.describe("desktop Sound", () => {
  test.use({ viewport: { width: 1063, height: 815 } });

  test("Grid and Tracker expose named panels and share one keyboard tab stop @webkit-desktop", async ({
    page,
  }) => {
    const sound = await openSound(page);
    const tablist = sound.getByRole("tablist", { name: "Sound view" });
    const grid = tablist.getByRole("tab", { name: "Grid", exact: true });
    const tracker = tablist.getByRole("tab", { name: "Tracker", exact: true });
    for (const [tab, name] of [
      [grid, "Grid"],
      [tracker, "Tracker"],
    ] as const) {
      const panel = sound.getByRole("tabpanel", { name, exact: true, includeHidden: true });
      await expect(tab).toHaveAttribute("aria-controls", /\S/);
      await expect(tab).toHaveAttribute("id", /\S/);
      await expect(panel).toHaveAttribute("id", (await tab.getAttribute("aria-controls"))!);
      await expect(panel).toHaveAttribute("aria-labelledby", (await tab.getAttribute("id"))!);
    }

    await expect(grid).toHaveAttribute("aria-selected", "true");
    await expect(tracker).toHaveAttribute("tabindex", "-1");
    await expect(sound.getByRole("tabpanel", { name: "Grid", exact: true })).toBeVisible();
    await expect(sound.getByRole("tabpanel", { name: "Tracker", exact: true })).toBeHidden();
    await grid.focus();
    await page.keyboard.press("ArrowRight");
    await expect(tracker).toBeFocused();
    await expect(tracker).toHaveAttribute("aria-selected", "true");
    await expect(sound.getByRole("tabpanel", { name: "Tracker", exact: true })).toBeVisible();
    await expect(sound.getByRole("tabpanel", { name: "Grid", exact: true })).toBeHidden();
    await page.keyboard.press("ArrowRight");
    await expect(grid).toBeFocused();
    await page.keyboard.press("End");
    await expect(tracker).toBeFocused();
    await page.keyboard.press("Home");
    await expect(grid).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(sound.getByRole("spinbutton", { name: "Tempo", exact: true })).toBeFocused();
  });

  test("the Sound editor passes the accessibility audit in both views", async ({ page }) => {
    const sound = await openSound(page);
    await expect(sound.getByTestId("sound-grid")).toBeVisible();
    await auditSound(page, "Grid");
    await sound.getByRole("tab", { name: "Tracker", exact: true }).click();
    await expect(sound.getByLabel("Voice 1, tick 0, note", { exact: true })).toBeVisible();
    await auditSound(page, "Tracker");
  });

  test("the Sound grid describes keyboard use and announces the new pitch", async ({ page }) => {
    const sound = await openSound(page);
    const grid = sound.getByTestId("sound-grid");
    const feedback = sound.locator('[aria-live="polite"]');
    await expect(grid).toHaveAccessibleName(/\S/);
    await expect(grid).toHaveAccessibleDescription(/Enter toggles a note/);
    await expect(feedback).toHaveText(/Voice 1, .+, \d+ ticks/);
    const previous = await feedback.textContent();
    await grid.press("ArrowDown");
    await expect(feedback).toHaveText(/Voice 1, .+, \d+ ticks/);
    await expect(feedback).not.toHaveText(previous!);
  });

  test("an invalid music file announces the cause and how to recover", async ({ page }) => {
    const sound = await openSound(page);
    await sound.getByLabel("Music file", { exact: true }).setInputFiles({
      name: "broken.mid",
      mimeType: "audio/midi",
      buffer: Buffer.from("Not a MIDI file."),
    });
    const preview = sound.getByRole("region", { name: "Music import", exact: true });
    await expect(preview.getByRole("alert")).toHaveText(
      "MIDI header is missing. Choose an SMF .mid file.",
    );
    await expect(preview.getByRole("button", { name: "Add SOUND" })).toHaveCount(0);
    await preview.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(preview).toBeHidden();
    await expect(sound.getByRole("button", { name: "Import MIDI or VGM…" })).toBeEnabled();
  });
});

test.describe("narrow and touch controls", () => {
  test("at the reflow width, Space opens Sound help and Esc returns focus @webkit-desktop", async ({
    page,
  }) => {
    // 320 CSS pixels is the content width of a 1280px window at 400% browser zoom.
    await page.setViewportSize({ width: 320, height: 840 });
    await openStarter(page, "Meadow");
    const title = page.getByRole("heading", { name: "Meadow", level: 1 });
    await expect(title).toBeVisible();
    expect(await title.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.getByTestId("part-sound:1").click();
    const sound = page.getByTestId("workspace-sound").filter({ visible: true });
    const help = sound.getByRole("button", { name: "What is SOUND?", exact: true });
    await expect(help).toBeVisible();
    await help.press("Space");
    const popover = page.getByRole("dialog", { name: "SOUND", exact: true });
    await expect(popover).toBeInViewport({ ratio: 1 });
    await expect(popover).toBeFocused();
    await expect(sound.getByTestId("sound-play")).toHaveAttribute("aria-pressed", "false");
    await page.screenshot({ path: test.info().outputPath("sound-help-reflow.png") });
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(help).toBeFocused();
    await expect(help).toHaveAttribute("aria-expanded", "false");
  });

  test.describe("touch", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test("tap the named Add and Help controls in Sound @phone", async ({ page }) => {
      await openStarter(page);
      // The start clicks with a mouse, which then rests on a heading that explains itself. A finger
      // rests nowhere.
      await page.mouse.move(0, 0);
      const add = page.getByTestId("parts-list").getByRole("button", {
        name: "Add a sound",
        exact: true,
      });
      await expect(add).toBeVisible();
      const { violations } = await new AxeBuilder({ page })
        .include('[data-testid="parts-list"] button[aria-label="Add a sound"]')
        .withRules(["target-size"])
        .analyze();
      expect.soft(violations, "Add a sound target").toEqual([]);
      await add.tap();
      const sound = page.getByRole("region", { name: "SOUND 2", exact: true });
      await expect(sound).toBeVisible();
      const help = sound.getByRole("button", { name: "What is SOUND?", exact: true });
      const popover = page.getByRole("dialog", { name: "SOUND", exact: true });
      await help.tap();
      await expect(popover).toBeInViewport({ ratio: 1 });
      await expect(popover).toContainText("Music and sound effects.");
      await help.tap();
      await expect(popover).toBeHidden();
    });
  });
});

test("gallery component examples have readable text contrast", async ({ page }) => {
  await page.goto("/ui-gallery.html");
  await expect(page.getByRole("heading", { name: "UI GALLERY" })).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const { violations } = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
  expect(violations).toEqual([]);
});

test("gallery fields announce errors and dialog dismissal returns focus @webkit-desktop", async ({
  page,
}) => {
  await page.goto("/ui-gallery.html");
  const exit = page.getByRole("textbox", { name: "Exit to", exact: true });
  await expect(exit).toHaveAttribute("aria-invalid", "true");
  await expect(exit).toHaveAccessibleDescription("Room 9 does not exist.");
  await expect(page.getByRole("alert").filter({ hasText: "Room 9 does not exist." })).toBeVisible();

  const open = page.getByRole("button", { name: "Open dialog", exact: true });
  const dialog = page.getByRole("dialog", { name: "Start fresh?", exact: true });
  for (const dismiss of ["Escape", "Close"]) {
    await open.press("Enter");
    await expect(dialog).toBeVisible();
    if (dismiss === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: dismiss, exact: true }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
  }
});
