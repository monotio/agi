import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { prepareGuidedPlaySound } from "../src/authoring/guidedProject.ts";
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

for (const aliases of [false, true]) {
  test(`a region cue refuses ${aliases ? "aliased" : "identical"} completion and started flags`, () => {
    const game = gameWithNames({
      done: { kind: "flag", num: 60 },
      started: { kind: "flag", num: aliases ? 60 : 61 },
    });
    const source = `// @rule grove "The grove" region
if (!isset(f40) && posn(o0, 20, 100, 60, 130)) {
  set(f40);
}
// @end
return;
`;
    game.write({ "logic:3": source });
    const operation = prepareGuidedPlaySound(game, {
      room: 3,
      sound: 1,
      on: { type: "region", rule: "grove" },
      flag: "done",
      startFlag: aliases ? "started" : "done",
    });
    assert.equal(
      !operation.ok && operation.code,
      "conflict",
      "sound clears its completion flag, so it cannot hold the started guard",
    );
  });
}
