import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
// #region example
import { openContainer } from "../../src/container/container.ts";
import { parseWordsTok } from "../../src/logic/words.ts";
import { CycleClock } from "../../src/runtime/cycleClock.ts";
import { Engine, HostWait } from "../../src/runtime/engine.ts";
import { loadAppearance } from "../src/render/appearance.ts";
import { compositeFrame, FRAME_HEIGHT, FRAME_WIDTH } from "../src/render/composite.ts";

/** Host a game from its files, named in capitals as on the original disks. */
async function hostGame(files: ReadonlyMap<string, Uint8Array>) {
  const container = openContainer(new Map(files));
  const words = files.get("WORDS.TOK");
  const keys: number[] = [];
  const engine = new Engine(
    container,
    {
      // The engine draws messages and text into the frame. These calls announce them.
      print() {},
      displayAt() {},
      statusLine() {},
      takeInputLine: () => null,
      takeKeys: () => keys.splice(0),
      // The game waits for a key: park it here until press() answers.
      waitKey() {
        throw new HostWait();
      },
    },
    new Map(words ? parseWordsTok(words).map(({ word, id }) => [word, id]) : []),
  );
  const appearance = await loadAppearance(engine.profile.id, files);
  const rgba = new Uint8ClampedArray(FRAME_WIDTH * FRAME_HEIGHT * 4);
  const tickMs = 1000 / engine.timing.soundHz;
  const cycles = new CycleClock(0, engine.timing.timerIncrementMs);
  let now = 0;
  return {
    engine,
    /** The player pressed a key: a letter's ASCII code, or an `AGI_KEY` such as 0x4d00 for Right. */
    press(key: number) {
      if (engine.awaitingHostAnswer) engine.deliverHostAnswer(key);
      else keys.push(key);
    },
    /** Call this `engine.timing.soundHz` times a second. */
    tick() {
      now += tickMs;
      engine.advanceClock(tickMs);
      engine.soundTick();
      // An open message or a parked wait answers at once. The game's own speed paces the rest.
      const parked =
        engine.modalKind !== null || engine.continuationPending || engine.hostInteractionPending;
      if (parked || cycles.poll(now, engine.pacingDelay)) engine.tick();
    },
    /** The frame as 320x200 RGBA for `new ImageData(pixels, 320, 200)`, drawn over black. */
    pixels() {
      const picRow = engine.displayBase;
      compositeFrame({ ...engine.getPresentation(), picRow, appearance }, rgba);
      return rgba;
    },
  };
}
// #endregion example

const RED = [0xaa, 0, 0, 255];
const WHITE = [255, 255, 255, 255];

/** A red room whose message waits for Enter, and which then waits for any key to end in blue. */
function game(): ReadonlyMap<string, Uint8Array> {
  const container = createContainer();
  container.putResource("picture", 4, Uint8Array.of(0xf0, 4, 0xf8, 0, 0, 0xff));
  container.putResource("picture", 1, Uint8Array.of(0xf0, 1, 0xf8, 0, 0, 0xff));
  const source = `
    if (isset(f200)) { return; }
    set(f200);
    assignn(v200, 4); load.pic(v200); draw.pic(v200); show.pic();
    print("Hello.");
    title: if (!have.key()) { goto title; }
    assignn(v200, 1); load.pic(v200); draw.pic(v200); show.pic();
    return;`;
  const dictionary = new Map<string, number>();
  container.putResource("logic", 0, assembleLogic(source, { dictionary }).payload);
  return container.files;
}

test("a host that follows docs/extending.md shows a game's frames and passes on its keys", async () => {
  const hosted = await hostGame(game());
  const pixel = (x: number, y: number) => [
    ...hosted.pixels().subarray((y * 320 + x) * 4, (y * 320 + x) * 4 + 4),
  ];
  const seconds = (count: number) => {
    for (let i = 0; i < count * hosted.engine.timing.soundHz; i++) hosted.tick();
  };
  seconds(1);
  assert.deepEqual(pixel(4, 20), RED, "the room's picture");
  const middle = [134, 92] as const;
  assert.deepEqual(pixel(...middle), WHITE, "the message covers the picture");
  hosted.press(13);
  seconds(1);
  assert.deepEqual(pixel(...middle), RED, "Enter closes the message");
  seconds(30);
  assert.deepEqual(pixel(...middle), RED, "the game waits as long as the player does");
  hosted.press(32);
  seconds(1);
  assert.deepEqual(pixel(...middle), [0, 0, 0xaa, 255], "the key lets the game go on");
});

test("docs/extending.md quotes the tested host", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const example = read("./host-example.test.ts").split(/^\/\/ #(?:end)?region example\n/m)[1]!;
  assert.ok(read("../../docs/extending.md").includes(`\`\`\`ts\n${example}\`\`\``));
});
