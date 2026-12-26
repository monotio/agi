import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { Engine } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { starterGame } from "./guided-game.ts";

function gameWithNames(added: Record<string, { kind: "variable" | "flag"; num: number }>) {
  const game = starterGame();
  game.write({ bindings: JSON.stringify({ ...JSON.parse(game.text("bindings")), ...added }) });
  return game;
}

test("a guided room preserves a reserved gameplay variable when drawing its picture", () => {
  const game = gameWithNames({ coins: { kind: "variable", num: 50 } });
  const added = game.add({ kind: "add-room", title: "Safe room" });
  assert.ok(added.affectedKeys.includes("logic:2"));
  const container = game.container();
  container.putResource(
    "logic",
    0,
    compileProjectLogic("call(2);\nreturn;", {
      profile: PROFILES[game.profileId],
      dictionary: new Map(),
      bindings: {},
    }).assembly.payload,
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
    { profile: PROFILES[game.profileId] },
  );
  engine.vars[50] = 7;
  engine.flags[5] = 1;
  engine.tick();
  assert.equal(engine.readState().pictureShown, true);
  assert.equal(engine.readState().vars[50], 7, "drawing the new picture must preserve coins");
});
