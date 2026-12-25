import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { Engine } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { starterGame } from "./guided-game.ts";

for (const operand of ["v032", "32", "coins"]) {
  test(`adding a room preserves a variable used as ${operand} by another LOGIC`, () => {
    const game = starterGame();
    const profile = PROFILES[game.profileId];
    const context = { profile, dictionary: new Map<string, number>(), bindings: {} };
    const custom = `${operand === "coins" ? "#define coins 32\n" : ""}assignn(${operand}, 7);\nreturn;\n`;
    assert.deepEqual(
      [...compileProjectLogic(custom, context).assembly.code],
      [3, 32, 7, 0],
      "the real assembler accepts this variable spelling with the same exact instructions",
    );
    game.write({ "logic:3": custom });
    const added = game.add({ kind: "add-room", title: "Another room" });
    assert.ok(added.affectedKeys.includes("logic:2"));
    assert.equal(game.text("logic:3"), custom);
    const container = game.container();
    container.putResource(
      "logic",
      0,
      compileProjectLogic("call(3);\ncall(2);\nreturn;", context).assembly.payload,
    );
    const engine = new Engine(
      container,
      {
        print: () => {},
        displayAt: () => {},
        statusLine: () => {},
        takeKeys: () => [],
        takeInputLine: () => null,
      },
      new Map(),
      { profile },
    );
    engine.flags[5] = 1;
    engine.tick();
    assert.equal(engine.readState().pictureShown, true);
    assert.equal(
      engine.readState().vars[32],
      7,
      "picture setup cannot clobber the other logic's variable",
    );
  });
}
