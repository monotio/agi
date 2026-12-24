import { expect, test } from "./test.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildZip } from "../src/archive/zip.ts";
import {
  isolateStorage,
  savedGameCard,
  screenText,
  textHook,
  waitForGameInput,
} from "./engineProbe.ts";

test("the first parser command waits for the worker's initial input mode", async ({ page }) => {
  const game = createContainer();
  game.putResource("picture", 0, Uint8Array.of(0xf0, 0, 0xf8, 0, 0, 0xff));
  const dictionary = new Map([["look", 1]]);
  game.putResource(
    "logic",
    0,
    assembleLogic(
      'if(!isset(f200)){set(f200);accept.input();load.pic(v0);draw.pic(v0);show.pic();}if(said("look")){display(4,2,"Look accepted");}return;',
      { dictionary },
    ).payload,
  );
  const archive = buildZip(
    [...game.files]
      .map(([name, data]) => ({ name, data }))
      .concat([{ name: "WORDS.TOK", data: buildWordsTok([{ word: "look", id: 1 }]) }]),
  );
  await isolateStorage(page);
  await page.addInitScript(() => {
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      original.call(this, message, Array.isArray(transfer) ? { transfer } : transfer);
      if (message.type === "boot") {
        // Queue the freeze behind the boot: the worker applies it before its
        // first timer pass, so no cycle runs until the gate releases.
        this.postMessage({ type: "pause", paused: true });
        Object.assign(window, {
          __firstCommandGate: () => this.postMessage({ type: "pause", paused: false }),
        });
      }
    };
  });
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "first-command.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(archive),
  });
  await savedGameCard(page, "first-command").getByTestId("btn-resume-cached").click();
  const input = page.getByTestId("input-line");
  await expect(input).toBeVisible();
  await expect(input).toBeDisabled();
  await page.evaluate(() =>
    (window as unknown as { __firstCommandGate: () => void }).__firstCommandGate(),
  );
  await expect(input).toBeEnabled();
  await input.fill("look");
  await input.press("Enter");
  await expect.poll(async () => (await textHook(page)).rows.join(" ")).toContain("Look accepted");
});

test("the first letter typed after a command starts the next command", async ({ page }) => {
  const game = createContainer();
  const words = ["look", "get", "lamp"].map((word, index) => ({ word, id: index + 2 }));
  game.putFile("WORDS.TOK", buildWordsTok(words));
  game.putResource("picture", 0, Uint8Array.of(0xff));
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) { set(f200); load.pic(v0); draw.pic(v0); show.pic(); accept.input(); }
       if (said("look")) { display(4, 2, "A dark room"); }
       if (said("get", "lamp")) { display(5, 2, "You have the lamp"); }
       return;`,
      { dictionary: new Map(words.map(({ word, id }) => [word, id])) },
    ).payload,
  );
  await isolateStorage(page);
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    let cycle: "before" | "held" | "released" = "before";
    Worker.prototype.postMessage = function (message, transfer) {
      // The game reads commands once per cycle. Hold the first one until the next letter is typed.
      if (cycle === "before" && message.type === "input") {
        cycle = "held";
        post.call(this, { type: "pause", paused: true });
      }
      post.call(this, message, Array.isArray(transfer) ? { transfer } : transfer);
      if (cycle === "held" && message.type === "edit" && message.text !== "") {
        cycle = "released";
        post.call(this, { type: "pause", paused: false });
      }
    };
  });
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "lamp.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data })))),
  });
  await savedGameCard(page, "lamp").getByTestId("btn-resume-cached").click();
  await waitForGameInput(page);

  await page.keyboard.type("look");
  await page.keyboard.press("Enter");
  await page.keyboard.type("g");
  await expect.poll(() => screenText(page)).toContain("A dark room");
  await expect.poll(async () => (await textHook(page)).rows[22]).toMatch(/g_?\s*$/);
  await page.keyboard.type("et lamp");
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page)).toContain("You have the lamp");
});
