/**
 * An update that keeps the running moment (`refit`): actors, item names, unused
 * parts and stamped pictures take their new versions while the room goes on.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { buildObjectFile } from "../src/authoring/inventory.ts";
import { buildView } from "../src/view/view.ts";
import type { GameContainer } from "../src/types.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";

const fill = (colour: number) => new Uint8Array([0xf0, colour, 0xf8, 80, 80, 0xff]);
const cels = (...sizes: [width: number, height: number, colour: number][]) =>
  buildView({
    loops: [
      {
        cels: sizes.map(([width, height, colour]) => ({
          width,
          height,
          pixels: new Array<number>(width * height).fill(colour),
        })),
      },
    ],
  });
/** Long enough to be still playing after every update here. */
const TUNE = new Uint8Array([
  8, 0, 15, 0, 15, 0, 15, 0, 60, 0, 0x23, 0x81, 0x94, 0xff, 0xff, 0xff, 0xff,
]);

const ROOM = `
if (isset(f5)) {
  assignn(v10, 1); load.pic(v10); draw.pic(v10); discard.pic(v10);
  load.view(1); add.to.pic(1, 0, 0, 100, 100, 9, 4);
  show.pic();
  load.view(0); animate.obj(o0); set.view(o0, 0); set.cel(o0, 1); position(o0, 20, 130);
  stop.cycling(o0); draw(o0);
  load.sound(1); sound(1, f30);
}
addn(v200, 1);
return;
`;

function game(change: (container: GameContainer) => void = () => {}): GameContainer {
  const container = createContainer();
  container.putFile("WORDS.TOK", buildWordsTok([{ word: "look", id: 100 }]));
  container.putFile(
    "OBJECT",
    buildObjectFile([
      { name: "key", startingRoom: 1 },
      { name: "lamp", startingRoom: 2 },
    ]),
  );
  const logic = (source: string) => assembleLogic(source, { dictionary: new Map() }).payload;
  container.putResource(
    "logic",
    0,
    logic("if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;"),
  );
  container.putResource("logic", 1, logic(ROOM));
  container.putResource("logic", 9, logic("return;"));
  container.putResource("picture", 1, fill(1));
  container.putResource("view", 0, cels([4, 4, 5], [4, 4, 6]));
  container.putResource("view", 1, cels([6, 6, 12]));
  container.putResource("view", 2, cels([3, 3, 3]));
  container.putResource("sound", 1, TUNE);
  change(container);
  return container;
}

const HOST: EngineHost = {
  print() {},
  displayAt() {},
  statusLine() {},
  takeInputLine: () => null,
  takeKeys: () => [],
  randomByte: () => 7,
};

function playing(container = game()): Engine {
  const engine = new Engine(container, HOST, new Map());
  for (let i = 0; i < 5; i++) engine.tick();
  assert.equal(engine.vars[0], 1);
  return engine;
}

type Image = Pick<GameContainer, "files">;
function update(engine: Engine, next: Image, refit: boolean) {
  return engine.commitPreviewUpdate(engine.preparePreviewUpdate({ files: next.files }, { refit }), {
    messageWaiting: true,
  });
}

/** The update goes in; the hero, the count of cycles and the tune are where they were. */
function keepsTheMoment(engine: Engine, next: Image): void {
  engine["objects"][0]!.x = 45;
  const cycles = engine.vars[200];
  const tune = engine.captureReplayState().sound;
  assert.ok(tune, "the tune plays");
  assert.equal(update(engine, next, true).status, "committed");
  assert.equal(engine["objects"][0]!.x, 45);
  assert.equal(engine.vars[200], cycles);
  assert.deepEqual(engine.captureReplayState().sound, tune);
  assert.equal(engine.flags[30], 0, "the tune has not ended");
  engine.tick();
  assert.equal(engine.vars[200], cycles! + 1);
}

test("a larger cel shows on the standing actor and the room goes on", () => {
  const next = game((c) => c.putResource("view", 0, cels([4, 4, 5], [9, 12, 6])));
  assert.equal(update(playing(), next, false).status, "restartRequired");
  const engine = playing();
  keepsTheMoment(engine, next);
  const hero = engine["objects"][0]!;
  assert.deepEqual([hero.cel, hero.width, hero.height], [1, 9, 12]);
  assert.equal(engine.getFrame().visual[(130 - 11) * 160 + 45 + 8], 6);
});

test("an actor whose cel is gone takes the first one", () => {
  const next = game((c) => c.putResource("view", 0, cels([5, 7, 5])));
  assert.equal(update(playing(), next, false).status, "restartRequired");
  const engine = playing();
  keepsTheMoment(engine, next);
  const hero = engine["objects"][0]!;
  assert.deepEqual([hero.cel, hero.width, hero.height, hero.celCount], [0, 5, 7, 1]);
});

/** A VIEW as an imported file can hold it: one loop, with these cels or none. */
const raw = (...sizes: [width: number, height: number][]) => {
  const at = 7 + 1 + sizes.length * 2;
  const cel = (height: number) => 3 + height;
  const offsets = sizes.map(
    (_, i) => at - 7 + sizes.slice(0, i).reduce((n, [, h]) => n + cel(h), 0),
  );
  return Uint8Array.from([
    ...[1, 1, 1, 0, 0, 7, 0, sizes.length],
    ...offsets.flatMap((offset) => [offset & 0xff, offset >> 8]),
    ...sizes.flatMap(([width, height]) => [width, height, 0, ...new Array<number>(height).fill(0)]),
  ]);
};
for (const [what, view] of [
  ["wider than the screen", raw([200, 4], [200, 4])],
  ["higher than the screen", raw([4, 4], [4, 200])],
  ["gone, with every other cel", raw()],
] as const)
  test(`an actor whose new cel is ${what} never takes it where it stands`, () => {
    const next = game((c) => c.putResource("view", 0, view));
    const engine = playing();
    const before = { ...engine["objects"][0]! };
    const plan = engine.preparePreviewUpdate({ files: next.files }, { refit: true });
    assert.equal(engine.previewKeepsMoment(plan), false, "the room starts again");
    assert.equal(
      engine.commitPreviewUpdate(plan, { messageWaiting: true }).status,
      "restartRequired",
    );
    assert.deepEqual({ ...engine["objects"][0]! }, before);
  });

test("an early game's actor still faces its way when only its colours change", () => {
  const profile = PROFILES["2.230"];
  const start = (colour: number) => {
    const container = createContainer();
    const cel = { width: 3, height: 1, transparentColor: 0, pixels: [1, colour, 0] };
    container.putResource(
      "view",
      0,
      buildView({ loops: [{ cels: [cel] }, { mirrorLoop: 0 }] }, profile),
    );
    const source = `if (!isset(f200)) {
      set(f200); load.view(0); animate.obj(o0); set.view(o0, 0); fix.loop(o0);
      stop.cycling(o0); position(o0, 20, 80); set.loop(o0, 1); draw(o0);
    } return;`;
    const logic = assembleLogic(source, { dictionary: new Map(), profile });
    container.putResource("logic", 0, logic.payload);
    const engine = new Engine(container, HOST, new Map(), { profile });
    engine.tick();
    return engine;
  };
  const row = (engine: Engine) => [...engine.getFrame().visual.slice(80 * 160 + 20, 80 * 160 + 23)];
  const engine = start(2);
  assert.deepEqual(row(engine), [15, 2, 1]);
  assert.equal(update(engine, { files: start(3).containerFiles }, true).status, "committed");
  assert.deepEqual(row(engine), [15, 3, 1]);
});

test("an item's new name shows and the item stays where the player put it", () => {
  const items = (...names: string[]) =>
    game((c) =>
      c.putFile("OBJECT", buildObjectFile(names.map((name) => ({ name, startingRoom: 3 })))),
    );
  assert.equal(update(playing(), items("brass key", "lamp"), false).status, "restartRequired");
  const engine = playing();
  engine.setItemLocation(0, 255);
  keepsTheMoment(engine, items("brass key", "lamp"));
  assert.deepEqual(
    engine.readState().inventory.map(({ name, room }) => [name, room]),
    [
      ["brass key", 255],
      ["lamp", 2],
    ],
  );
  // Two items that change places are other items, and a shorter list has lost one.
  assert.equal(update(playing(), items("lamp", "key"), true).status, "restartRequired");
  assert.equal(update(playing(), items("key"), true).status, "restartRequired");
});

test("a part nothing uses goes away while the room goes on; one in use needs a restart", () => {
  const directory = { logic: "LOGDIR", picture: "PICDIR", view: "VIEWDIR", sound: "SNDDIR" };
  const without = (kind: keyof typeof directory, num: number) => {
    const files = new Map(game().files);
    const entries = files.get(directory[kind])!.slice();
    files.set(directory[kind], entries.fill(0xff, num * 3, num * 3 + 3));
    return { files };
  };
  for (const [kind, num] of [
    ["view", 2],
    ["logic", 9],
  ] as const) {
    assert.equal(update(playing(), without(kind, num), false).status, "restartRequired");
    keepsTheMoment(playing(), without(kind, num));
  }
  for (const [kind, num] of [
    ["view", 0],
    ["view", 1],
    ["logic", 1],
    ["sound", 1],
    // Drawn, then discarded: the screen still comes from it.
    ["picture", 1],
  ] as const)
    assert.equal(
      update(playing(), without(kind, num), true).status,
      "restartRequired",
      `${kind} ${num}`,
    );
});

test("a picture with a cel drawn into it shows its edit and keeps that cel", () => {
  for (const change of [
    (c: GameContainer) => c.putResource("picture", 1, fill(2)),
    (c: GameContainer) => c.putResource("view", 1, cels([8, 5, 14])),
  ]) {
    assert.equal(update(playing(), game(change), false).status, "restartRequired");
    const engine = playing();
    keepsTheMoment(engine, game(change));
    const fresh = playing(game(change));
    engine["objects"][0]!.x = 20;
    engine.tick();
    assert.deepEqual(engine.getFrame(), fresh.getFrame());
    assert.deepEqual(engine.getCelPixels(), fresh.getCelPixels());
  }
});
