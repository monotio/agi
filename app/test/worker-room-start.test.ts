/** Player rule: every change that can go in does. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { create, DOCUMENTS, game, image, picture, restart } from "./updated-game.ts";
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
