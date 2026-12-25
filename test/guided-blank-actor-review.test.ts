import { test } from "node:test";
import assert from "node:assert/strict";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { starterGame, type GuidedGame } from "./guided-game.ts";

class ActorHost implements EngineHost {
  keys: number[] = [];
  waitKey(): number {
    return 13;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  takeInputLine(): string | null {
    return null;
  }
  playSound(): void {}
  print(): void {}
  displayAt(): void {}
  statusLine(): void {}
}

function play(game: GuidedGame) {
  const profile = PROFILES[game.profileId];
  const host = new ActorHost();
  const engine = new Engine(game.container(), host, game.words(), { profile });
  for (let cycle = 0; cycle < 6; cycle++) {
    // Acknowledge the template's welcome message through the real modal input.
    if (engine.modalKind === "print") engine.modalKey(13);
    engine.tick();
  }
  return { engine, host };
}

/** The template with the hero of Starter drawn as VIEW 7, and nobody in its room. */
function gameWithDrawing(parts: Record<string, string> = {}): GuidedGame {
  const view = createStarterProject("starter").sources.views.get(0);
  assert.ok(view);
  return starterGame("boilerplate", { "view:7": JSON.stringify(view), ...parts });
}
const place = (x: number, y: number) => ({ kind: "place-ego", room: 1, view: 7, x, y }) as const;
function refusal(game: GuidedGame, x = 100, y = 120): string {
  const outcome = game.prepare(place(x, y));
  return outcome.ok ? "accepted" : outcome.message;
}

test("Boilerplate boots as an actor-free game until an author adds one", () => {
  const game = starterGame("boilerplate");
  assert.equal(game.documents["view:1"], undefined);
  const { engine } = play(game);
  assert.equal(engine.readState().room, 1);
  assert.equal(engine.readState().inputEnabled, true);
  assert.deepEqual(engine.readObjects(), []);
});

test("Place hero installs an existing drawn VIEW into an actor-free room as one undoable edit", () => {
  const game = gameWithDrawing();
  const before = game.documents;
  const operation = game.add(place(100, 120));
  assert.deepEqual(operation.affectedKeys, ["logic:1"]);
  assert.ok(
    operation.showCode.some(({ key, text }) => key === "logic:1" && text.includes("set.view")),
  );
  const roomAfter = game.text("logic:1");
  assert.match(roomAfter, /animate\.obj\(o0\)/);
  assert.match(roomAfter, /load\.view\(7\)/);
  assert.match(roomAfter, /set\.view\(o0,\s*7\)/);
  assert.match(roomAfter, /position\(o0,\s*100,\s*120\)/);
  assert.match(roomAfter, /draw\(o0\)/);
  assert.match(roomAfter, /player\.control\(\)/);
  assert.equal(game.documents["view:7"], before["view:7"], "placing preserves the drawn VIEW");

  const { engine, host } = play(game);
  const ego = engine.readObjects().find(({ num }) => num === 0);
  assert.ok(ego, "the authored setup activates the hero");
  assert.equal(ego.view, 7);
  assert.equal(ego.x, 100);
  assert.equal(ego.y, 120);
  host.keys.push(0x4d00);
  for (let cycle = 0; cycle < 4; cycle++) engine.tick();
  assert.ok(
    engine.readObjects().find(({ num }) => num === 0)!.x > 100,
    "the hero walks to the right",
  );

  game.undo();
  assert.deepEqual(game.documents, before);
  assert.deepEqual(
    play(game).engine.readObjects(),
    [],
    "Undo returns the room to its actor-free state",
  );
  game.redo();
  assert.equal(game.text("logic:1"), roomAfter);
});

test("a placed hero moves its legs while walking and stands still otherwise", () => {
  const game = gameWithDrawing();
  game.add(place(20, 120));
  const { engine, host } = play(game);
  const cels = () => {
    const seen = new Set<number>();
    for (let cycle = 0; cycle < 12; cycle++) {
      engine.tick();
      seen.add(engine.readObjects().find(({ num }) => num === 0)!.cel);
    }
    return [...seen];
  };
  assert.deepEqual(cels(), [0], "standing");
  host.keys.push(0x4d00);
  assert.ok(cels().length > 1, "walking");
  host.keys.push(0x4d00);
  engine.tick();
  engine.tick();
  assert.deepEqual(cels(), [0], "standing again");
});

const UNSURE = "Studio cannot tell which VIEW the hero uses.";
const VARIABLES =
  "Studio cannot safely change the hero in this room because the hero setup uses variables.";
for (const [statement, reason] of [
  ["set.view(o0, 7);", "The room does not load VIEW 7 in a way Studio can change."],
  ["animate.obj(o0);", UNSURE],
  ["if (isset(f10)) { set.view(o0, 7); }", UNSURE],
  ["set.view.v(o0, v30);", VARIABLES],
  ["load.view.v(v30);", VARIABLES],
] as const)
  test(`Place hero refuses a room with a partial or computed setup: ${statement}`, () => {
    const game = gameWithDrawing();
    const room = game.text("logic:1");
    const custom = room.replace("  accept.input();", `  ${statement}\n  accept.input();`);
    assert.notEqual(custom, room);
    game.write({ "logic:1": custom });
    assert.equal(refusal(game), `${reason} Edit the room's LOGIC by hand.`);
  });

for (const [x, y, reason] of [
  [159, 120, "The hero is 7 × 24 pixels and does not fit at (159, 120)."],
  [100, 30, "The hero must stand lower than the horizon (Y 36)."],
  [100, 168, "Choose X from 0 to 159 and Y from 0 to 167."],
] as const)
  test(`Place hero checks that the hero fits at ${x},${y}`, () => {
    assert.equal(refusal(gameWithDrawing(), x, y), reason);
  });

test("Place hero refuses a place behind the walk barrier of the PICTURE as it is now", () => {
  const game = gameWithDrawing();
  game.write({ "picture:1": "pri 0\nfill 0,0\nend\n" });
  assert.match(refusal(game), /walk barrier/);
});

test("Place hero asks for a drawn cel instead of a transparent VIEW", () => {
  const cel = { width: 1, height: 1, transparentColor: 0, pixels: [0] };
  assert.equal(
    refusal(gameWithDrawing({ "view:7": JSON.stringify({ loops: [{ cels: [cel] }] }) })),
    "VIEW 7 has no drawable cel.",
  );
});
