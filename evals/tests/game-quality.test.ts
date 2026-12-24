/**
 * The quality measures against a game whose worth is known: a small finished adventure passes
 * every one, and with one thing broken it is marked for that thing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { compileProjectLogic } from "../../src/authoring/projectLogic.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { openContainer } from "../../src/container/container.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { buildView, type BuildCelInput } from "../../src/view/view.ts";
import { measureGame, qualityRow } from "../game-quality.ts";

const starter = createStarterProject("starter");
const profile = PROFILES[starter.profileId]!;
const room = (picture: number, arrival: string, rules: string) => `if (isset(new_room)) {
  assignn(v50, ${picture}); load.pic(v50); draw.pic(v50); show.pic();
  set.horizon(74); animate.obj(o0); load.view(hero_view); set.view(o0, hero_view);
  position(o0, 80, 140); draw(o0); accept.input(); assignn(max_score, 15); ${arrival}
}
${rules}`;

/** A key under a pot in the garden opens the cottage, and the story ends inside. */
const game = {
  meadow: room(
    1,
    "",
    `if (said("look")) { print("A cottage with a door. You hear a bird."); }
if (said("look", "cottage")) { print("The door has a lock."); }
if (said("look", "door")) { print("It needs a key."); }
if (said("hear", "bird")) { load.sound(chime_sound); sound(chime_sound, f60); }
if (said("open", "door")) {
  if (has(i0)) { addn(score, 10); new.room(3); } else { print("It is locked."); }
}
if (posn(o0, 150, 100, 159, 167)) { new.room(2); }`,
  ),
  garden: room(
    2,
    "",
    `if (said("look")) { print("A pot stands in the grass."); }
if (said("look", "pot")) { print("There is a key under the pot."); }
if (said("get", "key") && !isset(f61)) {
  set(f61); get(i0); addn(score, 5); print("You have the key.");
}
if (posn(o0, 0, 100, 9, 167)) { new.room(1); }`,
  ),
  cottage: room(3, `print("You are home. The end.");`, ""),
  meadowPicture: starter.sources.pictures.get(1)!,
  heroColor: -1,
  /** What Room 1 is instead of the meadow, which is Room 4 then. */
  titleRoom: "",
};

function build(source: typeof game): ReadonlyMap<string, Uint8Array> {
  const words = "look cottage door bird hear open pot get key".split(" ");
  const dictionary = new Map(words.map((word, index) => [word, 100 + index]));
  const container = openContainer(starter.files());
  for (const [word, id] of starter.sources.words)
    if (!dictionary.has(word)) dictionary.set(word, id + 500);
  container.putFile(
    "WORDS.TOK",
    buildWordsTok([...dictionary].map(([word, id]) => ({ word, id }))),
  );
  container.putFile("OBJECT", buildObjectFile([{ name: "key", startingRoom: 2 }], profile));
  const { meadow, garden, cottage, titleRoom } = source;
  const logics = [starter.sources.logics.get(0)!, meadow, garden, cottage];
  if (titleRoom)
    logics.splice(1, 3, titleRoom, garden.replace("new.room(1)", "new.room(4)"), cottage, meadow);
  const context = { profile, dictionary, bindings: starter.bindings };
  for (const [num, text] of logics.entries())
    container.putResource("logic", num, compileProjectLogic(text, context).assembly.payload);
  const pictures = [source.meadowPicture, "vis 10\nfill 80,100\n", "vis 6\nfill 80,100\n"];
  for (const [num, text] of pictures.entries())
    container.putResource("picture", num + 1, compilePictureSource(text, { profile }).bytes);
  const paint = (cel: BuildCelInput) => ({
    ...cel,
    pixels: [...cel.pixels].map((color) =>
      source.heroColor < 0 || color === (cel.transparentColor ?? 0) ? color : source.heroColor,
    ),
  });
  const { loops } = starter.sources.views.get(0)!;
  const painted = loops.map((loop) => (loop.cels ? { ...loop, cels: loop.cels.map(paint) } : loop));
  container.putResource("view", 0, buildView({ loops: painted }, profile));
  return container.files;
}

/** The measures that ask for a look. */
function marked(changes: Partial<typeof game>): string[] {
  const quality = measureGame(build({ ...game, ...changes }));
  assert.ok(quality.complete, "the players tried everything");
  return Object.entries(qualityRow(quality)).flatMap(([name, cell]) =>
    cell.endsWith("*") ? [name] : [],
  );
}

test("a finished game passes every measure, and the way to its end is told", () => {
  const quality = measureGame(build(game));
  assert.deepEqual(
    Object.values(qualityRow(quality)).filter((cell) => cell.endsWith("*")),
    [],
  );
  assert.equal(quality.end?.room, 3);
  assert.deepEqual(
    quality.end.path.filter((step) => step.startsWith("say")),
    ["say get key", "say open door"],
  );
});

/** A title over the meadow, from the arrival until `done` holds. */
const title = (hold: string, done: string) =>
  game.meadow.replace(
    "assignn(max_score, 15);",
    `assignn(max_score, 15); if (!isset(f70)) { ${hold} }`,
  ) +
  `\nif (!isset(f70)) { increment(v70); if (${done}) { set(f70); accept.input(); player.control(); } }`;
const TITLES: Record<string, string> = {
  "a title that waits for a key": title("prevent.input(); program.control();", "have.key()"),
  "a title that ends by itself after a while": title(
    "prevent.input(); program.control(); assignn(v71, 0);",
    "greatern(v71, 2)",
  ).replace(
    "increment(v70);",
    "increment(v70); if (equaln(v70, 250)) { assignn(v70, 0); increment(v71); }",
  ),
};
for (const [what, meadow] of Object.entries(TITLES))
  test(`${what} does not hide the game behind it`, () => {
    const { rooms, end } = measureGame(build({ ...game, meadow }));
    assert.deepEqual([...rooms.keys()].sort(), [1, 2, 3]);
    assert.equal(end?.room, 3);
  });

test("a title in a room of its own is passed with a key, also when the game takes sentences", () => {
  const quality = measureGame(
    build({
      ...game,
      // The game starts in Room 1, so the title is there and the meadow moves to Room 4.
      titleRoom: `if (isset(new_room)) {
  assignn(v50, 3); load.pic(v50); draw.pic(v50); show.pic(); accept.input();
}
if (have.key()) { new.room(4); }`,
    }),
  );
  assert.deepEqual([...quality.rooms.keys()].sort(), [1, 2, 3, 4]);
  assert.equal(quality.end?.room, 3);
});

const { meadow, garden, cottage, meadowPicture } = game;
const DAMAGE: Record<string, [Partial<typeof game>, string[]]> = {
  "a key that cannot be taken": [
    { garden: garden.replace("get(i0);", "") },
    ["end", "points", "rooms"],
  ],
  "a clue that never names the key": [
    {
      meadow: meadow.replace("It needs a key.", "It is locked."),
      garden: garden.replace("a key under", "something under"),
    },
    ["by guessing"],
  ],
  "points nobody can earn": [
    {
      meadow: meadow.replace("max_score, 15", "max_score, 20"),
      garden: garden.replace("max_score, 15", "max_score, 20"),
      cottage: cottage.replace("max_score, 15", "max_score, 20"),
    },
    ["points"],
  ],
  "a room with no way out": [
    { garden: garden.replace("new.room(1);", "") },
    ["end", "points", "rooms", "one way", "stuck"],
  ],
  "a scene where nothing can be done": [
    { cottage: cottage.replace("The end.", "").replace("max_score, 15", "max_score, 20") },
    ["end", "points", "one way", "stuck"],
  ],
  "a command that stops the game": [
    {
      garden: garden.replace(
        `print("There is a key under the pot.");`,
        `print("A key."); call(77);`,
      ),
    },
    ["faults"],
  ],
  "a silent game in one colour, with no depth": [
    {
      meadow: meadow.replace(/load\.sound.*f60\);/, ""),
      meadowPicture: meadowPicture.replace(/^pri .*$/gm, ""),
      heroColor: 10,
    },
    ["hero lost", "walk behind", "sounds"],
  ],
};
for (const [what, [changes, expected]] of Object.entries(DAMAGE))
  test(`${what}: marked for a look`, () => assert.deepEqual(marked(changes), expected));
