import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { buildZip } from "../src/archive/zip.ts";
import type { WorkerInbound } from "../src/worker/workerProtocol.ts";
import { savedGameCard, screenText, textHook, waitForCycles } from "./engineProbe.ts";
import { prepareIsolatedPage } from "./logicDebugShared.ts";
import { expect, test } from "./test.ts";

function gateGameZip(): Buffer {
  const game = createContainer();
  const dictionary = new Map([
    ["open", 2],
    ["gate", 3],
  ]);
  game.putFile("WORDS.TOK", buildWordsTok([...dictionary].map(([word, id]) => ({ word, id }))));
  game.putResource("picture", 0, Uint8Array.of(0xff));
  game.putResource(
    "logic",
    0,
    assembleLogic(
      `if (!isset(f200)) {
         set(f200);
         configure.screen(1, 22, 0);
         load.pic(v250); draw.pic(v250); show.pic();
         accept.input();
         print("Welcome to the gate.");
       }
       if (said("open", "gate")) { increment(v50); }
       display(4, 2, "Gate openings: %v50");
       return;`,
      { dictionary },
    ).payload,
  );
  return Buffer.from(buildZip([...game.files].map(([name, data]) => ({ name, data }))));
}

test("Enter submits only the command already typed and keeps the next draft @webkit-desktop", async ({
  page,
}) => {
  await prepareIsolatedPage(page);
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    const held = new WeakSet<Worker>();
    Worker.prototype.postMessage = function (message: WorkerInbound, transfer) {
      // Keep Enter and the next nonempty edit ahead of the same input cycle.
      // Only the worker pauses, so the game's real keyboard and input handlers still run.
      if ((message.type === "key" && message.code === 13) || message.type === "input") {
        post.call(this, { type: "pause", paused: true });
        held.add(this);
      }
      post.call(this, message, Array.isArray(transfer) ? { transfer } : transfer);
      if (message.type === "edit" && message.text !== "" && held.delete(this)) {
        post.call(this, { type: "pause", paused: false });
      }
    };
  });
  await page.goto("/");
  await page.getByTestId("game-zip-input").setInputFiles({
    name: "gate.zip",
    mimeType: "application/zip",
    buffer: gateGameZip(),
  });
  await savedGameCard(page, "gate").getByTestId("btn-resume-cached").click();
  await expect.poll(async () => (await textHook(page)).modal).toBe("print");
  await expect.poll(() => screenText(page)).toContain("Welcome to the gate.");
  const input = page.getByTestId("input-line");
  await expect(input).toBeEnabled();
  await input.focus();
  await expect(input).toBeFocused();
  await page.getByTestId("game-canvas").click({ position: { x: 20, y: 20 } });
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();
  await expect.poll(() => screenText(page)).toContain("Gate openings: 0");
  expect((await textHook(page)).profile).toBe("2.936");

  const enterThenType = async (draft: string) => {
    await input.press("Enter");
    await expect.poll(async () => (await textHook(page)).paused).toBe(true);
    await input.fill(draft);
    await waitForCycles(page, 2);
  };

  await expect(input).toHaveValue("");
  await enterThenType("open gate");
  const beforeSubmit = (await textHook(page)).rows;
  expect(beforeSubmit[4]?.trim()).toBe("Gate openings: 0");
  expect(beforeSubmit[22]).toContain("open gate");
  await expect(input).toHaveValue("open gate");

  await enterThenType("lo");
  const afterSubmit = (await textHook(page)).rows;
  expect(afterSubmit[4]?.trim()).toBe("Gate openings: 1");
  expect(afterSubmit[22]).toContain("lo");
  await expect(input).toHaveValue("lo");
});
