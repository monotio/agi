import { test, expect } from "./test.ts";
import type { Page } from "@playwright/test";
import { observe, textHook, waitForCycles } from "./engineProbe.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildZip } from "../src/archive/zip.ts";

test.use({ keepDetectedProfileOption: false });

async function boot(page: Page, clickWalk: boolean): Promise<void> {
  const game = createContainer();
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {
         set(f200);
         configure.screen(1, 22, 0);
         load.pic(v250); draw.pic(v250); show.pic();
         animate.obj(o0); load.view(0); set.view(o0, 0); position(o0, 20, 100);
         assignn(v251, 1); step.size(o0, v251); step.time(o0, v251); draw(o0);
         set.key(0, 60, 1); set.key(0, 61, 2);
         accept.input();
       }
       if (controller(c1)) { print("Hello"); }
       if (controller(c2)) { restart.game(); }
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  game.putResource("picture", 0, Uint8Array.of(0xff));
  game.putResource("view", 0, Uint8Array.of(0, 0, 1, 0, 0, 7, 0, 1, 3, 0, 4, 1, 0, 0x54, 0));
  game.putFile("WORDS.TOK", new Uint8Array(52));

  await page.addInitScript(
    (enabled) => localStorage.setItem("monotio_agi.clickWalk", enabled ? "on" : "off"),
    clickWalk,
  );
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "pc-modal.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data })))),
  });
  await page.getByTestId("profile-picker-select").selectOption("2.936");
  await page.getByTestId("profile-picker-confirm").click();
  await page.getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).egoX).toBe(20);
}

async function openModal(page: Page, key: "F2" | "F3"): Promise<void> {
  await page.getByTestId("input-line").press(key);
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
}

async function canvasPoint(page: Page): Promise<{ x: number; y: number }> {
  // Click away from the message window, at the same spot a free-play click can walk ego to.
  const box = (await page.getByTestId("game-canvas").boundingBox())!;
  return { x: box.x + box.width * 0.75, y: box.y + box.height * 0.65 };
}

for (const clickWalk of [false, true]) {
  test(`PC mouse dismissal requires game focus with Click to walk ${clickWalk ? "on" : "off"} @webkit-desktop`, async ({
    page,
  }) => {
    await boot(page, clickWalk);
    await openModal(page, "F2");
    const { x, y } = await canvasPoint(page);

    await page.getByTestId("btn-exit").focus();
    await page.mouse.click(x, y);
    await expect(page.getByTestId("input-line")).toBeFocused();
    await observe(page);
    expect((await textHook(page)).modal).toBe("print");

    await page.mouse.click(x, y);
    await expect.poll(async () => (await textHook(page)).modal).toBe(null);
    await waitForCycles(page, 4);
    expect((await textHook(page)).egoX).toBe(20);
  });
}

test("PC mouse presses cannot dismiss confirmations or turn a closed modal into a walk", async ({
  page,
}) => {
  await boot(page, true);
  await openModal(page, "F3");
  const { x, y } = await canvasPoint(page);
  await page.mouse.click(x, y);
  await observe(page);
  expect((await textHook(page)).modal).toBe("print");
  await page.keyboard.press("Escape");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);

  await openModal(page, "F2");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 30, y);
  await page.mouse.move(x, y);
  await page.mouse.up();
  await observe(page);
  expect((await textHook(page)).modal).toBe("print");

  await page.getByTestId("game-canvas").evaluate((canvas) => {
    window.addEventListener(
      "pointerdown",
      (event) => {
        canvas.dispatchEvent(
          new PointerEvent("pointercancel", { bubbles: true, pointerId: event.pointerId }),
        );
      },
      { once: true },
    );
  });
  await page.mouse.click(x, y);
  await observe(page);
  expect((await textHook(page)).modal).toBe("print");

  await page.mouse.down();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBe(null);
  await page.mouse.up();
  await waitForCycles(page, 4);
  expect((await textHook(page)).egoX).toBe(20);
  await page.mouse.click(x, y);
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(20);
});
