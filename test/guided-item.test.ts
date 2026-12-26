import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkspaceAction } from "../app/src/studio/workspace/workspaceGuided.ts";
import { buildObjectFile } from "../src/authoring/inventory.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { starterGame, type GuidedGame } from "./guided-game.ts";

const ENTER = 0x0d;
type Thing = Extract<WorkspaceAction, { kind: "add-item" }>;
const KEY: Thing = {
  kind: "add-item",
  room: 1,
  name: "Key",
  view: 1,
  x: 110,
  y: 120,
  response: "You take the key.",
};

class Host implements EngineHost {
  keys: number[] = [];
  lines: string[] = [];
  printed: string[] = [];
  waitKey(): number {
    return 0;
  }
  takeKeys(): number[] {
    return this.keys.splice(0);
  }
  takeInputLine(): string | null {
    return this.lines.shift() ?? null;
  }
  playSound(): void {}
  print(text: string): void {
    this.printed.push(text);
  }
  displayAt(): void {}
  statusLine(): void {}
}

/** Starter with a drawn 8 × 8 VIEW 1. */
function workspace(): GuidedGame {
  const drawn = { width: 8, height: 8, transparentColor: 15, pixels: Array(64).fill(14) };
  return starterGame("starter", { "view:1": JSON.stringify({ loops: [{ cels: [drawn] }] }) });
}
function add(game: GuidedGame, thing: Partial<Thing> = {}): string {
  game.add({ ...KEY, ...thing });
  return game.text("logic:1");
}
function refusal(game: GuidedGame, thing: Partial<Thing> = {}): string {
  const outcome = game.prepare({ ...KEY, ...thing });
  return outcome.ok ? "accepted" : outcome.message;
}
function play(game: GuidedGame) {
  const profile = PROFILES[game.profileId];
  const host = new Host();
  const engine = new Engine(game.container(), host, game.words(), { profile });
  const type = (line: string) => {
    host.lines.push(line);
    for (let cycle = 0; cycle < 3; cycle++) engine.tick();
    const said = host.printed.at(-1);
    host.keys.push(ENTER);
    engine.tick();
    return said;
  };
  for (let cycle = 0; cycle < 6; cycle++) engine.tick();
  return { engine, type };
}

test("a thing lies in its room until the player takes it", () => {
  const game = workspace();
  const room = add(game);
  // The LOGIC of the cookbook's recipe "Show an object until the player takes it".
  assert.ok(
    room.endsWith(`// The key lies here until the player takes it.
if (isset(new_room) && obj.in.room(i0, current_room)) {
  load.view(1);
  animate.obj(o1);
  set.view(o1, 1);
  position(o1, 110, 120);
  ignore.objs(o1);
  draw(o1);
}
if (said("get", "key")) {
  if (obj.in.room(i0, current_room)) {
    get(i0);
    erase(o1);
    print("You take the key.");
  } else {
    print("You see no key here.");
  }
}
`),
    room,
  );
  assert.deepEqual(JSON.parse(game.text("inventory")), [{ name: "key", startingRoom: 1 }]);

  const { engine, type } = play(game);
  const lying = () => engine.readObjects().find(({ num }) => num === 1);
  assert.deepEqual([lying()?.view, lying()?.x, lying()?.y], [1, 110, 120]);
  assert.equal(type("pick up key"), "You take the key.", "pick up means the same as get");
  assert.equal(lying(), undefined, "the drawing leaves the screen");
  assert.equal(type("get key"), "You see no key here.");
  assert.equal(type("take key"), "You see no key here.", "take means the same as get");
});

test("a thing works in a room that jumps to a label on its closing line", () => {
  const game = workspace();
  const room = game.text("logic:1");
  game.write({ "logic:1": `${room}goto done;\ndone: return;\n` });
  add(game);
  assert.equal(play(game).type("get key"), "You take the key.");
});

test("two things in a room keep apart, and one high up stays where it was put", () => {
  const game = workspace();
  add(game);
  const room = add(game, { name: "gold coin", x: 20, y: 60, response: "Shiny." });
  assert.match(
    room,
    /position\(o2, 20, 60\);\n {2}ignore\.objs\(o2\);\n {2}ignore\.horizon\(o2\);/,
  );
  assert.match(room, /said\("get", "gold", "coin"\)[^}]*get\(i1\);\n {4}erase\(o2\);/);
  const { engine, type } = play(game);
  const coin = engine.readObjects().find(({ num }) => num === 2)!;
  assert.deepEqual([coin.x, coin.y], [20, 60]);
  assert.equal(type("get gold coin"), "Shiny.");
});

test("a thing keeps apart from what a shared LOGIC moves, as source or as bytes", () => {
  const shared = "animate.obj(o1);\ncall(8);\nreturn;\n";
  const inner = "animate.obj(o2);\nreturn;\n";
  for (const compile of [
    (source: string) => source,
    (source: string) => assembleLogic(source, { dictionary: new Map() }).payload,
  ]) {
    const game = workspace();
    game.write({ "logic:8": compile(inner), "logic:9": compile(shared) });
    const room = game.text("logic:1");
    game.write({ "logic:1": `${room}call(9);\n` });
    assert.match(add(game), /draw\(o3\);/);
  }
});

test("a room can get its thing first and its hero afterwards", () => {
  const game = workspace();
  game.add({ kind: "add-room", title: "Cave" });
  add(game, { room: 2 });
  game.add({ kind: "place-ego", room: 2, view: 0, x: 80, y: 140 });
});

test("a thing that cannot work is refused with the reason", () => {
  const game = workspace();
  add(game);
  assert.equal(refusal(game, { name: "key" }), "OBJECTS already has a key. Choose another name.");
  assert.match(refusal(game, { name: "!" }), /^Name the thing with one to four plain words/);
  assert.match(
    refusal(game, { name: "coin", x: 156 }),
    /^The coin is 8 × 8 pixels and does not fit/,
  );
  assert.match(refusal(game, { name: "coin", view: 9 }), /^VIEW 9 has no drawable cel/);
  assert.match(refusal(game, { name: "coin", response: " " }), /^Response must be/);
});

test("an object that lies unseen in the room gets its drawing, and no second object", () => {
  const game = workspace();
  const objects = JSON.stringify([
    { name: "Key", startingRoom: 1 },
    { name: "Wizard's staff", startingRoom: 1 },
  ]);
  game.write({ inventory: objects });
  add(game);
  const room = add(game, { name: "Wizard's staff" });
  assert.match(room, /get\(i0\);[^]*get\(i1\);/);
  assert.equal(game.text("inventory"), objects);
  assert.equal(refusal(game), "OBJECTS already has a key. Choose another name.");
});

test("a game opened from its AGI files keeps every object it has", () => {
  const game = workspace();
  const objects = [
    { name: "?", startingRoom: 0 },
    { name: "Lamp", startingRoom: 255 },
    { name: "Rope", startingRoom: 7 },
  ];
  game.write({ inventory: buildObjectFile(objects, PROFILES[game.profileId]) });
  const room = add(game);
  assert.match(room, /get\(i3\);/);
  assert.deepEqual(JSON.parse(game.text("inventory")), [
    ...objects,
    { name: "key", startingRoom: 1 },
  ]);
  assert.equal(refusal(game, { name: "lamp" }), "OBJECTS already has a lamp. Choose another name.");
});

test("a room whose LOGIC stops as the hero enters is refused, for the thing would never show", () => {
  const game = workspace();
  const room = game.text("logic:1");
  const stops = room.replace("  accept.input();\n}", "  accept.input();\n  return;\n}");
  assert.notEqual(stops, room);
  game.write({ "logic:1": stops });
  assert.equal(
    refusal(game),
    "This room's LOGIC stops early when the hero enters. Add the thing in the LOGIC.",
  );
});
