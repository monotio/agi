/**
 * Click-to-walk: a mouse click on the screen is pointer input for the
 * Amiga/IIgs profiles (it walks ego to the click), and on PC profiles while
 * Settings → Advanced… → Click to walk is on (off in the browser suites).
 * The game mirrors test/click-move.test.ts: ego is a 4-wide block parked at
 * (20, 100) with step size and time 1, so a click at frame (161, 108) walks
 * ego to x = 161/2 - 2 = 78.
 */
import { test, expect } from "./test.ts";
import type { Page } from "@playwright/test";
import {
  isolateStorage,
  observe,
  openGameOptions,
  textHook,
  waitForCycles,
} from "./engineProbe.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildZip } from "../src/archive/zip.ts";

test.use({ keepDetectedProfileOption: false });

/** 1 loop, 1 cel: a solid width x height block of color 5. */
function solidView(width: number, height: number): Uint8Array {
  const rows = Array.from({ length: height }, () => [0x50 | width, 0]).flat();
  return new Uint8Array([0, 0, 1, 0, 0, 7, 0, 1, 3, 0, width, height, 0, ...rows]);
}

function clickGame(repeatPlayerControl = false, acceptInput = false, pacing = 0): Buffer {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {
         set(f200);
         ${pacing > 0 ? `assignn(v10, ${pacing});` : ""}
         configure.screen(1, 22, 0);
         load.pic(v250); draw.pic(v250); show.pic();
         animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
         assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
         set.key(1, 4, 1);
         ${acceptInput ? "accept.input();" : "prevent.input();"}
       }
       if (controller(c1)) { print("Hello"); }
       ${repeatPlayerControl ? "player.control();" : ""}
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("picture", 0, Uint8Array.of(0xff));
  game.putResource("view", 0, solidView(4, 10));
  game.putFile("WORDS.TOK", new Uint8Array(52));
  const files = [...game.files].map(([name, data]) => ({ name, data }));
  return Buffer.from(buildZip(files));
}

async function importClickGame(
  page: Page,
  name: string,
  repeatPlayerControl = false,
  acceptInput = false,
  pacing = 0,
): Promise<void> {
  await page.getByTestId("game-zip-input").setInputFiles({
    name: `${name}.zip`,
    mimeType: "application/zip",
    buffer: clickGame(repeatPlayerControl, acceptInput, pacing),
  });
}

/** Boot the imported game under `profile` and wait for ego at (20, 100). */
async function bootClickGame(
  page: Page,
  name: string,
  profile: string,
  repeatPlayerControl = false,
  acceptInput = false,
  pacing = 0,
): Promise<void> {
  await importClickGame(page, name, repeatPlayerControl, acceptInput, pacing);
  const picker = page.getByTestId("profile-picker-dialog");
  await expect(picker).toBeVisible();
  await page.getByTestId("profile-picker-select").selectOption(profile);
  await page.getByTestId("profile-picker-confirm").click();
  await expect(picker).toBeHidden();
  await page
    .locator("[data-testid^='saved-game-card-']", { hasText: name })
    .getByTestId("btn-resume-cached")
    .click();
  await expect.poll(async () => (await textHook(page)).profile).toBe(profile);
  await expect.poll(async () => (await textHook(page)).egoX).toBe(20);
  await waitForCycles(page, 2);
}

/** A touch tap at frame pixel (x, y) — offset by half a pixel so the floor lands on it exactly. */
async function tapFramePixel(page: Page, x: number, y: number): Promise<void> {
  const box = await page.locator(".screen").boundingBox();
  if (!box) throw new Error("no visible game surface");
  await page.touchscreen.tap(
    box.x + ((x + 0.5) * box.width) / 320,
    box.y + ((y + 0.5) * box.height) / 200,
  );
}

async function openClickWalkToggle(page: Page) {
  await openGameOptions(page, "settings-menu");
  const advanced = page.getByTestId("settings-advanced");
  await expect(advanced).toBeVisible();
  if ((await advanced.getAttribute("aria-expanded")) !== "true") await advanced.click();
  const toggle = page.getByTestId("toggle-click-walk");
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).toBeVisible();
  return toggle;
}
/** A mouse click at frame pixel (x, y) — offset by half a pixel so the floor lands on it exactly. */
async function clickFramePixel(page: Page, x: number, y: number): Promise<void> {
  // The screen stays mounted while GPU initialization replaces the visible canvas.
  const surface = page.locator(".screen");
  const box = await surface.boundingBox();
  if (!box) throw new Error("no visible game surface");
  await page.mouse.click(
    box.x + ((x + 0.5) * box.width) / 320,
    box.y + ((y + 0.5) * box.height) / 200,
  );
}

test("a mouse click walks ego on the Amiga profile", async ({ page, context }) => {
  const cdp = await context.newCDPSession(page);
  await isolateStorage(page);
  await page.addInitScript(() => localStorage.setItem("monotio_agi.crtAmount", "0"));
  await page.goto("/");
  await bootClickGame(page, "click-walk-amiga", "amiga-2.316");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });

  await clickFramePixel(page, 161, 108);
  await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);
  expect((await textHook(page)).egoY).toBe(100);
});

// README "Click to walk": PC games walk on a click or tap while that setting
// is on (it is off in the browser suites, as the original PC had no pointer).
test("with Click to walk off, the same click leaves ego still on a PC profile", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.addInitScript(() => localStorage.setItem("monotio_agi.crtAmount", "0"));
  await page.goto("/");
  await bootClickGame(page, "click-walk-pc", "2.936", false, true);

  await clickFramePixel(page, 161, 108);
  await observe(page);
  expect((await textHook(page)).egoX).toBe(20);
});

test("with Click to walk on, a mouse click walks ego to the spot on a PC profile, stops, and ignores status and prompt rows", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.addInitScript(() => {
    localStorage.setItem("monotio_agi.crtAmount", "0");
    localStorage.setItem("monotio_agi.clickWalk", "on");
  });
  await page.goto("/");
  await bootClickGame(page, "click-walk-pc-on", "2.936", false, true);

  // Status bar (y = 2) and prompt/input rows (y = 180) lie outside the 168-row play area.
  await clickFramePixel(page, 161, 2);
  await clickFramePixel(page, 161, 180);
  await observe(page);
  await waitForCycles(page, 3);
  const unchanged = await textHook(page);
  expect([unchanged.egoX, unchanged.egoY]).toEqual([20, 100]);

  await clickFramePixel(page, 161, 108);
  await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);
  expect((await textHook(page)).egoY).toBe(100);
  await waitForCycles(page, 4);
  const settled = await textHook(page);
  expect([settled.egoX, settled.egoY]).toEqual([78, 100]);
});

test("pressing an arrow key mid-walk cancels a PC click walk", async ({ page }) => {
  await isolateStorage(page);
  await page.addInitScript(() => {
    localStorage.setItem("monotio_agi.crtAmount", "0");
    localStorage.setItem("monotio_agi.clickWalk", "on");
  });
  await page.goto("/");
  await bootClickGame(page, "click-walk-pc-cancel", "2.936", false, true, 2);

  // Target x = 148, y = 100 (128 steps at 100 ms/step).
  await clickFramePixel(page, 301, 108);
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(22);

  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await textHook(page)).egoY).toBeLessThan(100);

  // Second ArrowUp toggles north off so ego stands still well short of x = 148.
  await page.keyboard.press("ArrowUp");
  await waitForCycles(page, 2);
  const stopped = await textHook(page);
  expect(stopped.egoX).toBeLessThan(148);
  await waitForCycles(page, 3);
  const after = await textHook(page);
  expect([after.egoX, after.egoY]).toEqual([stopped.egoX, stopped.egoY]);
});

test("Settings → Advanced… → Click to walk persists across reload and toggles PC click walking live", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.addInitScript(() => localStorage.setItem("monotio_agi.crtAmount", "0"));
  await page.goto("/");

  const initialToggle = await openClickWalkToggle(page);
  await expect(initialToggle).toHaveAttribute("aria-checked", "false");
  await initialToggle.click();
  await expect(initialToggle).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  await page.reload();
  const reloadedToggle = await openClickWalkToggle(page);
  await expect(reloadedToggle).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  await bootClickGame(page, "click-walk-toggle", "2.936", false, true);
  await clickFramePixel(page, 161, 108);
  await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);

  const liveToggle = await openClickWalkToggle(page);
  await expect(liveToggle).toHaveAttribute("aria-checked", "true");
  await liveToggle.click();
  await expect(liveToggle).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-menu-menu")).toBeHidden();

  await clickFramePixel(page, 45, 108);
  await observe(page);
  await waitForCycles(page, 3);
  expect((await textHook(page)).egoX).toBe(78);
});

test.describe("by touch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("with Click to walk on, a tap walks ego to the spot on a PC profile, stops, and ignores status and prompt rows @phone", async ({
    page,
  }) => {
    await isolateStorage(page);
    await page.addInitScript(() => {
      localStorage.setItem("monotio_agi.crtAmount", "0");
      localStorage.setItem("monotio_agi.touchControls", "on");
      localStorage.setItem("monotio_agi.clickWalk", "on");
    });
    await page.goto("/");
    await bootClickGame(page, "tap-walk-pc-on", "2.936", false, true);

    await tapFramePixel(page, 161, 2);
    await tapFramePixel(page, 161, 180);
    await observe(page);
    await waitForCycles(page, 3);
    const unchanged = await textHook(page);
    expect([unchanged.egoX, unchanged.egoY]).toEqual([20, 100]);

    await tapFramePixel(page, 161, 108);
    await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);
    await waitForCycles(page, 4);
    const settled = await textHook(page);
    expect([settled.egoX, settled.egoY]).toEqual([78, 100]);
  });

  test("a title screen with accept.input and erased ego advances on tap instead of dropping a walk @phone", async ({
    page,
  }) => {
    const titleGame = createContainer();
    titleGame.putResource(
      "logic",
      0,
      assembleLogic(
        `if (!isset(f200)) {
           set(f200);
           configure.screen(1, 22, 0);
           load.pic(v250); draw.pic(v250); show.pic();
           animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
           assignn(v251, 1); step.size(o0, v251); step.time(o0, v251);
           erase(o0);
           accept.input();
           display(10, 10, "Press Enter");
         }
         if (!isset(f201) && have.key()) {
           set(f201);
           clear.lines(10, 10, 0);
           draw(o0);
         }
         return;`,
        { dictionary: new Map() },
      ).payload,
    );
    titleGame.putResource("picture", 0, Uint8Array.of(0xff));
    titleGame.putResource("view", 0, solidView(4, 10));
    titleGame.putFile("WORDS.TOK", new Uint8Array(52));
    const zipBuffer = Buffer.from(
      buildZip([...titleGame.files].map(([name, data]) => ({ name, data }))),
    );

    await isolateStorage(page);
    await page.addInitScript(() => {
      localStorage.setItem("monotio_agi.crtAmount", "0");
      localStorage.setItem("monotio_agi.touchControls", "on");
      localStorage.setItem("monotio_agi.clickWalk", "on");
    });
    await page.goto("/");
    await page.getByTestId("game-zip-input").setInputFiles({
      name: "title-tap-pc.zip",
      mimeType: "application/zip",
      buffer: zipBuffer,
    });
    const picker = page.getByTestId("profile-picker-dialog");
    await expect(picker).toBeVisible();
    await page.getByTestId("profile-picker-select").selectOption("2.936");
    await page.getByTestId("profile-picker-confirm").click();
    await expect(picker).toBeHidden();
    await page
      .locator("[data-testid^='saved-game-card-']", { hasText: "title-tap-pc" })
      .getByTestId("btn-resume-cached")
      .click();
    await expect.poll(async () => (await textHook(page)).rows.join("\n")).toContain("Press Enter");

    // Ego is erased even though accept.input() is active: tap sends Enter and starts play.
    await tapFramePixel(page, 161, 108);
    await expect
      .poll(async () => (await textHook(page)).rows.join("\n"))
      .not.toContain("Press Enter");
    await expect.poll(async () => (await textHook(page)).egoX).toBe(20);
    await waitForCycles(page, 2);

    // Once ego is drawn in play, tapping walks ego to (78, 100).
    await tapFramePixel(page, 161, 108);
    await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);
  });

  test("a finger tap still walks ego on PC when On-screen controls are hidden @phone", async ({
    page,
  }) => {
    await isolateStorage(page);
    await page.addInitScript(() => {
      localStorage.setItem("monotio_agi.crtAmount", "0");
      localStorage.setItem("monotio_agi.touchControls", "off");
      localStorage.setItem("monotio_agi.clickWalk", "on");
    });
    await page.goto("/");
    await bootClickGame(page, "tap-walk-controls-hidden", "2.936", false, true);
    await expect(page.getByTestId("touch-controls")).toBeHidden();

    await tapFramePixel(page, 161, 108);
    await expect.poll(async () => (await textHook(page)).egoX, { timeout: 20_000 }).toBe(78);
    await waitForCycles(page, 4);
    const settled = await textHook(page);
    expect([settled.egoX, settled.egoY]).toEqual([78, 100]);
  });

  for (const profile of ["amiga-2.316", "iigs-1.014"] as const) {
    test(`hiding On-screen controls does not let a touch tap walk ego during prevent.input on ${profile} @phone`, async ({
      page,
    }) => {
      await isolateStorage(page);
      await page.addInitScript(() => {
        localStorage.setItem("monotio_agi.crtAmount", "0");
        localStorage.setItem("monotio_agi.touchControls", "off");
      });
      await page.goto("/");
      await bootClickGame(page, `tap-cutscene-${profile}`, profile, false, false);
      await expect(page.getByTestId("touch-controls")).toBeHidden();

      await tapFramePixel(page, 161, 108);
      await observe(page);
      await waitForCycles(page, 4);
      const cutscene = await textHook(page);
      expect([cutscene.egoX, cutscene.egoY]).toEqual([20, 100]);
    });
  }
});

for (const target of [
  { name: "horizontal", x: 51, y: 108, egoX: 23, egoY: 100 },
  { name: "vertical", x: 45, y: 105, egoX: 20, egoY: 97 },
  { name: "diagonal", x: 51, y: 105, egoX: 23, egoY: 97 },
]) {
  test(`later Amiga repeated player.control retains ${target.name} click destination`, async ({
    page,
  }) => {
    await isolateStorage(page);
    await page.addInitScript(() => localStorage.setItem("monotio_agi.crtAmount", "0"));
    await page.goto("/");
    await bootClickGame(page, `click-repeat-${target.name}`, "amiga-2.310", true);
    await clickFramePixel(page, target.x, target.y);
    // The heartbeat may still predate the click by up to 250 ms. Establish
    // a post-input observation before counting cycles; otherwise twelve
    // reported cycles can include time before the click was delivered.
    await expect
      .poll(async () => {
        const state = await textHook(page);
        return [state.egoX, state.egoY];
      })
      .not.toEqual([20, 100]);
    // Reading after twelve further cycles catches walking through the target.
    await waitForCycles(page, 12);
    const arrived = await textHook(page);
    expect([arrived.egoX, arrived.egoY]).toEqual([target.egoX, target.egoY]);
    await waitForCycles(page, 4);
    const settled = await textHook(page);
    expect([settled.egoX, settled.egoY]).toEqual([target.egoX, target.egoY]);
    await page.screenshot({ path: test.info().outputPath(`${target.name}-arrival.png`) });
  });
}

test.describe(() => {
  // About the GPU stage, so it creates one (e2e/test.ts `gpuStage`).
  test.use({ gpuStage: true });

  for (const amount of [0, 0.5, 1]) {
    test(`CRT amount ${amount} clicks the displayed frame point`, async ({ page }) => {
      await isolateStorage(page);
      await page.addInitScript(
        (value) => localStorage.setItem("monotio_agi.crtAmount", String(value)),
        amount,
      );
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/");
      await bootClickGame(page, `crt-click-${amount}`, "amiga-2.316");
      const canvas = page.getByTestId("gpu-canvas");
      await expect(canvas).toBeVisible();
      const box = (await canvas.boundingBox())!;
      // Independently invert Full's documented warp to display frame pixel
      // (241, 138). Half has no glass yet; the beam cannot move its centre.
      let cx = (2 * 241.5) / 320 - 1;
      let cy = (2 * 138.5) / 200 - 1;
      if (amount === 1) {
        const tx = cx / (1.04 * 1.08),
          ty = cy / (1.04 * 1.08);
        for (let i = 0; i < 10; i++) {
          cx = tx / (1 + 0.035 * cy * cy);
          cy = ty / (1 + 0.045 * cx * cx);
        }
      }
      await page.mouse.click(
        box.x + ((cx + 1) * box.width) / 2,
        box.y + ((cy + 1) * box.height) / 2,
      );
      await expect
        .poll(async () => [(await textHook(page)).egoX, (await textHook(page)).egoY])
        .toEqual([118, 130]);
    });
  }
});

test("Amiga right double-click triggers 0x0401 and clicking inside the print window dismisses it @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.addInitScript(() => localStorage.setItem("monotio_agi.crtAmount", "0"));
  await page.goto("/");
  await bootClickGame(page, "amiga-right-dbl-and-win-click", "amiga-2.316");

  const box = (await page.locator(".screen").boundingBox())!;
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  // Single right-click does not fire 0x0401.
  await page.mouse.click(centerX, centerY, { button: "right" });
  await waitForCycles(page, 2);
  expect((await textHook(page)).modal).toBe(null);

  // Double right-click fires 0x0401 -> controller(c1) -> print("Hello").
  await page.mouse.click(centerX, centerY, { button: "right" });
  await page.mouse.click(centerX, centerY, { button: "right" });
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");

  // Clicking outside the window (y = 80..103) leaves it open.
  await clickFramePixel(page, 161, 130);
  await observe(page);
  expect((await textHook(page)).modal).toBe("print");

  // Clicking inside the window at (160, 88) dismisses it.
  await clickFramePixel(page, 160, 88);
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
});
