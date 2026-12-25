/** Player rule: every change that can go in does, and nobody waits while the app looks at how the room starts. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Engine } from "../../src/runtime/engine.ts";
import { create, DOCUMENTS, game, image, NEW_ROOM, picture, restart } from "./updated-game.ts";
import { replayHistorySegment } from "./worker-ctx.ts";

const { "logic:1": _room, "logic:2": _other, ...SHARED } = DOCUMENTS;
/** LOGIC 0 draws and runs everything; no room has a LOGIC of its own. */
const ALONE: Readonly<Record<string, string>> = {
  ...SHARED,
  "logic:0": `if (!isset(f70)) {
  set(f70);
  assignn(v0, 1);
  load.pic(v0);
  draw.pic(v0);
  show.pic();
  accept.input();
}
if (said("look")) { print("Old words"); }
increment(v80);
return;`,
};
const changes: [string, Record<string, string>, number][] = [
  ["a word", { words: '[["look",10],["sparkle",11]]' }, 1],
  [
    "an item",
    { inventory: '[{"name":"key","startingRoom":1},{"name":"rope","startingRoom":2}]' },
    1,
  ],
  ["a PICTURE it does not show", { "picture:2": "vis 6\nfill 1,1\nend\n" }, 1],
  ["the PICTURE it shows", { "picture:1": "vis 4\nfill 1,1\nend\n" }, 4],
  ["LOGIC 0", { "logic:0": ALONE["logic:0"]!.replace("Old words", "New words") }, 1],
];
for (const who of ["the Agent", "the creator"])
  for (const moment of ["as it runs", "under a message"])
    for (const [what, change, color] of changes)
      test(`a game that LOGIC 0 runs alone takes ${what} from ${who} ${moment}, and keeps its place`, async (t) => {
        const h = await create(t, { documents: ALONE });
        if (moment === "under a message") {
          h.send({ type: "input", text: "look" });
          h.cycles(1);
          h.tick();
          assert.equal(h.ctx.run.engine!.modalKind, "print");
        }
        const before = h.ctx.run.engine!.vars[80]!;
        assert.ok(before > 0);
        h.update(
          { ...ALONE, ...change },
          who === "the creator" ? restart() : undefined,
          "ordinary",
        );
        if (moment === "under a message") h.send({ type: "key", code: 13 });
        h.cycles(3);
        const engine = h.ctx.run.engine!;
        assert.ok(engine.vars[80]! > before, "the game runs on");
        assert.equal(engine.vars[0], 1);
        assert.equal(picture(h.ctx), color);
        const [recorded, ...more] = h.segments();
        assert.equal(more.length, 0);
        const drive = replayHistorySegment(recorded!);
        assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
        assert.deepEqual(game(drive.ctx), game(h.ctx));
        assert.deepEqual(image(drive.ctx), image(h.ctx));
      });

/** Count the passes that every engine runs, the hidden copies' included. */
function passes(t: TestContext, each: () => void = () => {}): () => number {
  const { tick } = Engine.prototype;
  const counted = t.mock.method(Engine.prototype, "tick", function (this: Engine) {
    each();
    return tick.call(this);
  });
  return () => counted.mock.callCount();
}

const LOOP = DOCUMENTS["logic:1"]!.replace("  show.pic();", "  show.pic();\n  again: goto again;");
for (const [what, from, to] of [
  ["gets a start that never returns", DOCUMENTS["logic:1"]!, LOOP],
  ["loses a start that never returns", LOOP, DOCUMENTS["logic:1"]!],
] as const)
  test(`an Update of a room that ${what} goes in without a wait`, async (t) => {
    const h = await create(t);
    if (from === LOOP) h.update({ ...DOCUMENTS, "logic:1": LOOP }, restart());
    const count = passes(t);
    h.update({ ...DOCUMENTS, "logic:1": to }, restart(), "ordinary");
    // A pass that never returns takes as long as sixty that do.
    assert.ok(count() < 10, `${count()} passes`);
    h.tick(10);
    assert.equal(h.ctx.run.engine!.repeatingLogic, to === LOOP ? 1 : null);
  });

const NEW_WORD = '[["look",10],["sparkle",11]]';
test("on a slow computer an Update never waits, and a new word leaves the room as it is", async (t) => {
  const h = await create(t);
  let time = h.ctx.ports.now();
  t.mock.method(h.ctx.ports, "now", () => time);
  const count = passes(t, () => (time += 200));
  // The room takes a second of play to start.
  const slow = DOCUMENTS["logic:1"]!.replace("  show.pic();", '  show.pic();\n  print("Hello");');
  h.update({ ...DOCUMENTS, "logic:1": slow }, restart(), "ordinary");
  assert.ok(count() < 10, `${count()} passes`);
  assert.equal(h.ctx.run.engine!.vars[83], 2, "times the room started");
  h.update({ ...DOCUMENTS, "logic:1": slow, words: NEW_WORD }, restart(), "ordinary");
  assert.equal(h.ctx.run.engine!.vars[83], 2, "the room goes on");
});

for (const [what, again] of [
  ["leads to another room", "new.room(2);"],
  ["has a mistake", "random(77, 77, v86); load.pic(v86);"],
] as const)
  test(`a new word leaves the game as it is where the room's next start ${what}`, async (t) => {
    const room = DOCUMENTS["logic:1"]!.replace(
      "  accept.input();",
      `  accept.input();\n  if (v83 == 2) { ${again} }`,
    );
    const h = await create(t, { documents: { ...DOCUMENTS, "logic:1": room } });
    const { cycleCount } = h.ctx.run.cycle;
    h.update({ ...DOCUMENTS, "logic:1": room, words: NEW_WORD }, restart(), "ordinary");
    h.cycles(3);
    assert.equal(h.ctx.run.cycle.stopped, null);
    assert.ok(h.ctx.run.cycle.cycleCount > cycleCount);
    const { vars } = h.ctx.run.engine!;
    assert.deepEqual([vars[0], vars[83]], [1, 1], "the room, and the times it started");
    assert.equal(h.ctx.boot.liveDictionary.get("sparkle"), 11);
    // A new picture shows only when the room starts again.
    const both = {
      ...DOCUMENTS,
      "logic:1": room,
      words: NEW_WORD,
      "picture:1": "vis 4\nfill 1,1\nend\n",
    };
    h.update(both, restart(), "ordinary");
    h.cycles(1);
    assert.ok(h.ctx.run.engine!.vars[83]! > 1);
  });

const { "logic:2": _gone, ...FEWER } = DOCUMENTS;
for (const [what, also] of [
  [
    "gives an item another name",
    { ...DOCUMENTS, inventory: DOCUMENTS["inventory"]!.replace("key", "brass key") },
  ],
  ["removes a room nobody is in", FEWER],
] as const)
  test(`a change to how the room starts goes in when it also ${what}`, async (t) => {
    const h = await create(t);
    h.update({ ...also, "logic:1": NEW_ROOM["logic:1"]! }, undefined, "ordinary");
    h.cycles(2);
    const { vars } = h.ctx.run.engine!;
    assert.deepEqual([vars[0], vars[81], vars[83]], [1, 2, 2], "the new start ran");
    const drive = replayHistorySegment(h.segments().at(-1)!);
    assert.deepEqual([drive.error, drive.diverged], [null, null]);
    assert.deepEqual(game(drive.ctx), game(h.ctx));
  });
