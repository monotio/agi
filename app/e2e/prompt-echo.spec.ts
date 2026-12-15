import { expect, test } from "./test.ts";
import { gameHint, isolateStorage } from "./engineProbe.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildView } from "../../src/view/view.ts";
import { buildZip } from "../src/archive/zip.ts";

test("typing and Backspace repaint a prompt over a sprite stamp until Escape @webkit-desktop", async ({
  page,
}) => {
  const game = createContainer();
  game.putResource("picture", 0, Uint8Array.of(0xff));
  game.putFile("WORDS.TOK", new Uint8Array(52));
  game.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 4, height: 8, pixels: Array<number>(32).fill(1) }] }] }),
  );
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {
         set(f200); configure.screen(1, 22, 0);
         load.pic(v250); draw.pic(v250); show.pic(); load.view(1);
         display(12, 5, "ABC");
         add.to.pic(1, 0, 0, 20, 95, 15, 4);
         add.to.pic(1, 0, 0, 28, 95, 15, 4);
         accept.input(); set.key(0, 60, 1);
       }
       if (controller(c1)) { get.string(s1, "?", 12, 4, 1); }
       return;`,
      { dictionary: new Map() },
    ).payload,
  );
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "prompt-echo.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data })))),
  });
  await page.getByTestId("btn-resume-cached").click();

  const pixel = (x: number) =>
    page.getByTestId("game-canvas").evaluate((canvas: HTMLCanvasElement, px) => {
      const rgba = canvas.getContext("2d")!.getImageData(px, 96, 1, 1).data;
      return [...rgba.subarray(0, 3)];
    }, x);
  const blue = [0, 0, 170];
  const black = [0, 0, 0];
  const white = [255, 255, 255];
  await expect.poll(() => pixel(41)).toEqual(blue);
  await page.getByTestId("input-line").focus();
  await page.keyboard.press("F2");
  await expect(await gameHint(page, "prompt-hint")).toBeVisible();

  await expect.poll(() => pixel(41)).toEqual(black);
  await page.keyboard.type("X");
  await expect.poll(() => pixel(41)).toEqual(white);
  await expect.poll(() => pixel(56)).toEqual(blue);
  await page.screenshot({ path: test.info().outputPath("prompt-with-answer.png") });
  await page.keyboard.press("Backspace");
  await expect.poll(() => pixel(41)).toEqual(black);
  await page.keyboard.type("X");
  await expect.poll(() => pixel(41)).toEqual(white);
  await page.keyboard.press("Escape");
  await expect(await gameHint(page, "prompt-hint")).toBeHidden();
  await expect.poll(() => pixel(41)).toEqual(blue);
});
