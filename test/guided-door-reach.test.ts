import { test } from "node:test";
import assert from "node:assert/strict";
import { readProjectDocuments } from "../src/authoring/projectDocuments.ts";
import { ProjectDraft } from "../src/authoring/projectDraft.ts";
import { compileProjectSelection } from "../src/authoring/projectSelection.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import {
  prepareGuidedAddRoom,
  prepareGuidedConnectDoor,
  type GuidedContext,
  type GuidedOutcome,
} from "../src/authoring/guidedProject.ts";
import { openContainer } from "../src/container/container.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";
import { buildView } from "../src/view/view.ts";

const ARROW = { up: 0x4800, left: 0x4b00, right: 0x4d00, down: 0x5000 };
const DIRECTION = { up: 1, right: 3, down: 5, left: 7 };

class Host implements EngineHost {
  keys: number[] = [];
  waitKey(): number {
    return 0;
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

function change(ctx: GuidedContext, key: string, content: string | Uint8Array): void {
  ctx.draft.apply(ctx.draft.propose(ctx.draft.capture(), key, [{ key, content }]));
}

function source(ctx: GuidedContext, key: string): string {
  return ctx.draft.capture().read(key)!.content as string;
}

/** Starter's Meadow and a second room, with a hero this wide when given. */
function workspace(heroWidth?: number): GuidedContext {
  const project = createStarterProject("starter");
  const files = Object.fromEntries(project.files());
  const sources: Record<string, string> = {};
  for (const [num, text] of project.sources.logics) sources[`logic:${num}`] = text;
  for (const [num, text] of project.sources.pictures) sources[`picture:${num}`] = text;
  const read = readProjectDocuments({
    files,
    profileId: project.profileId,
    sources,
    bindings: project.bindings,
  });
  const ctx = { draft: new ProjectDraft(read.documents), files, profileId: project.profileId };
  if (heroWidth !== undefined) {
    const pixels = new Uint8Array(heroWidth * 24).fill(4);
    const cel = { width: heroWidth, height: 24, transparentColor: 15, pixels };
    change(ctx, "view:0", buildView({ loops: Array.from({ length: 4 }, () => ({ cels: [cel] })) }));
  }
  apply(prepareGuidedAddRoom(ctx, { title: "Garden", egoView: "hero_view" }));
  return ctx;
}

function apply(outcome: GuidedOutcome): void {
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.message);
  outcome.apply();
}

const box = (x1: number, y1: number, x2: number, y2: number) => ({ x1, y1, x2, y2 });
type Box = ReturnType<typeof box>;

function door(ctx: GuidedContext, drawn: Box, room = 1): GuidedOutcome {
  return prepareGuidedConnectDoor(ctx, { room, destination: 3 - room, box: drawn });
}

function written(ctx: GuidedContext, room = 1): string {
  return /if \(posn\(o0, ([^)]*)\)/.exec(source(ctx, `logic:${room}`))![1]!;
}

/** The game as a player starts it, in the Meadow. */
function play(ctx: GuidedContext): { host: Host; engine: Engine } {
  const profile = PROFILES[ctx.profileId];
  const keys = ctx.draft.dirtyKeys();
  const built = compileProjectSelection({ ...ctx, keys }).compiled.files();
  const words = parseWordsTok(built.get("WORDS.TOK")!).map(({ word, id }) => [word, id] as const);
  const host = new Host();
  const engine = new Engine(openContainer(built, { profile }), host, new Map(words), { profile });
  for (let cycle = 0; cycle < 20; cycle++) engine.tick();
  assert.equal(engine.readState().room, 1);
  return { host, engine };
}

function walk({ host, engine }: ReturnType<typeof play>, key: keyof typeof ARROW, room: number) {
  // The arrow of the way he already walks would stop him.
  if (engine.readState().egoDirection !== DIRECTION[key]) host.keys.push(ARROW[key]);
  for (let cycle = 0; cycle < 400 && engine.readState().room !== room; cycle++) engine.tick();
  return engine.readState().room;
}

// The feet of a hero stop his own width before the right edge, and below the horizon (74 here).
const EDGES: readonly [side: keyof typeof ARROW, hero: number, drawn: Box, stored: string][] = [
  ["right", 7, box(154, 78, 159, 165), "153, 78, 159, 165"],
  ["right", 30, box(154, 78, 159, 165), "130, 78, 159, 165"],
  ["right", 3, box(154, 78, 159, 165), "154, 78, 159, 165"],
  ["right", 3, box(159, 78, 159, 165), "157, 78, 159, 165"],
  ["left", 7, box(0, 78, 2, 165), "0, 78, 2, 165"],
  ["left", 30, box(0, 78, 2, 165), "0, 78, 2, 165"],
  ["down", 7, box(60, 166, 100, 167), "60, 166, 100, 167"],
  ["up", 7, box(60, 0, 100, 6), "60, 0, 100, 75"],
  ["up", 7, box(60, 66, 100, 74), "60, 66, 100, 75"],
];
for (const [side, hero, drawn, stored] of EDGES)
  test(`a door drawn at ${JSON.stringify(drawn)} opens for a hero ${hero} wide who walks ${side}`, () => {
    const ctx = workspace(hero);
    apply(door(ctx, drawn));
    assert.equal(walk(play(ctx), side, 2), 2, "the hero walks into the other room");
    assert.equal(written(ctx), stored);
  });

test("the door on the other side leads back", () => {
  const ctx = workspace();
  apply(door(ctx, box(154, 78, 159, 165)));
  apply(door(ctx, box(0, 60, 5, 165), 2));
  const game = play(ctx);
  assert.equal(walk(game, "right", 2), 2);
  assert.equal(walk(game, "left", 1), 1);
});

test("a door the hero already reaches keeps the numbers as drawn", () => {
  for (const drawn of [box(140, 100, 159, 160), box(18, 70, 27, 100), box(153, 90, 159, 120)]) {
    const ctx = workspace();
    apply(door(ctx, drawn));
    assert.equal(written(ctx), Object.values(drawn).join(", "));
  }
});

test("a door behind a wall is refused in a sentence that says what to do", () => {
  // The red door of the cottage: the wall in front of it keeps the hero two rows below.
  const refused = door(workspace(), box(18, 70, 27, 96));
  assert.equal(
    refused.ok ? "" : refused.message,
    "The hero cannot walk into this box. Draw it where the hero can walk.",
  );
});

// Only the LOGIC that alone settles where the hero stands can rule a box out.
const START = "  position(o0, 80, 140);\n";
const UNSETTLED: readonly [does: string, from: string, to: string][] = [
  ["moves the hero itself", "", "if (isset(f200)) { reposition.to(o0, 22, 90); }\n"],
  ["lowers the horizon later", "", "if (isset(f200)) { set.horizon(20); }\n"],
  ["leaves before it places the hero", START, `  if (equaln(v1, 2)) { return; }\n${START}`],
  ["calls another LOGIC on entry", START, `${START}  if (equaln(v1, 2)) { call(255); }\n`],
];
for (const [does, from, to] of UNSETTLED)
  test(`a door behind a wall is taken in a room whose LOGIC ${does}`, () => {
    const ctx = workspace();
    const room = source(ctx, "logic:1");
    const at = room.lastIndexOf(from);
    assert.notEqual(at, -1);
    change(ctx, "logic:1", room.slice(0, at) + to + room.slice(at + from.length));
    apply(door(ctx, box(18, 70, 27, 96)));
    assert.equal(written(ctx), "18, 70, 27, 96");
  });

test("a door opens in the half of a room that the hero enters over a screen edge", () => {
  const ctx = workspace();
  const picture = source(ctx, "picture:1");
  change(ctx, "picture:1", picture.replace("line 0,74 159,74", "$&\nline 70,74 70,167"));
  const edge = "if (equaln(v2, 2)) { new.room(";
  const meadow = source(ctx, "logic:1").replace(START, `if (!equaln(v1, 2)) { ${START.trim()} }\n`);
  change(ctx, "logic:1", `${edge}2); }\n${meadow}`);
  change(ctx, "logic:2", `${edge}1); }\n${source(ctx, "logic:2")}`);
  apply(door(ctx, box(20, 120, 50, 160)));
  const game = play(ctx);
  assert.equal(walk(game, "right", 2), 2, "over the right edge of the Meadow");
  assert.equal(walk(game, "right", 1), 1, "and in again over its left edge");
  assert.equal(walk(game, "right", 2), 2, "through the door behind the wall");
});

// The hero comes in at the edge he left by, on or beside the door back, as a creator draws it.
type Spot = { x: number; y: number };
const RIGHT = box(148, 100, 159, 160);
const LEFT = box(3, 100, 14, 160);

function doorTo(ctx: GuidedContext, room: number, drawn: Box, arrival: Spot & { view?: number }) {
  return prepareGuidedConnectDoor(ctx, { room, destination: 3 - room, box: drawn, arrival });
}

/** The hero comes into a room and nobody touches a key. */
function staysIn({ engine }: ReturnType<typeof play>, room: number): Spot {
  const arrived = engine.readState();
  for (let cycle = 0; cycle < 60; cycle++) engine.tick();
  const { room: now, egoX: x, egoY: y } = engine.readState();
  assert.equal(now, room, "the hero stays in the room");
  assert.deepEqual({ x, y }, { x: arrived.egoX, y: arrived.egoY }, "and stands where he came in");
  return { x, y };
}

for (const hero of [3, 7, 30])
  for (const [first, second] of [
    [1, 2],
    [2, 1],
  ] as const)
    test(`doors both ways between two rooms, room ${first} first, let a hero ${hero} wide stay where he arrives`, () => {
      const ctx = workspace(hero);
      const doors = {
        1: () => apply(doorTo(ctx, 1, RIGHT, { x: 8, y: 140 })),
        2: () => apply(doorTo(ctx, 2, LEFT, { x: 154, y: 140 })),
      };
      doors[first]();
      doors[second]();
      const game = play(ctx);
      for (let round = 0; round < 2; round++) {
        assert.equal(walk(game, "right", 2), 2);
        assert.deepEqual(staysIn(game, 2), { x: 15, y: 140 }, "just inside the door on the left");
        assert.equal(walk(game, "left", 1), 1);
        const beside = Math.min(147, 159 - hero);
        assert.deepEqual(staysIn(game, 1), { x: beside, y: 140 }, "just inside the door here");
      }
    });

test("a hero who arrives clear of every door stands exactly where the creator put him", () => {
  const ctx = workspace();
  apply(door(ctx, LEFT, 2));
  apply(doorTo(ctx, 1, RIGHT, { x: 15, y: 140 }));
  assert.match(source(ctx, "logic:2"), /position\(o0, 15, 140\);\n {4}assignn/);
});

test("a hero put above the horizon or over the right edge does not slide into a door there", () => {
  const top = workspace();
  apply(door(top, box(60, 66, 100, 74)));
  apply(doorTo(top, 2, LEFT, { x: 80, y: 60 }));
  const up = play(top);
  assert.equal(walk(up, "up", 2), 2);
  assert.equal(walk(up, "left", 1), 1);
  assert.deepEqual(staysIn(up, 1), { x: 80, y: 76 });
  const wide = workspace(30);
  apply(door(wide, box(140, 100, 150, 160), 2));
  apply(doorTo(wide, 1, RIGHT, { x: 155, y: 140 }));
  const over = play(wide);
  assert.equal(walk(over, "right", 2), 2);
  assert.deepEqual(staysIn(over, 2), { x: 129, y: 140 });
});

test("the hero steps out of a door on the side of the room, not behind the door or a wall", () => {
  const ctx = workspace();
  // An edge of the garden close behind the door, and a shed that shuts in its middle.
  const walls = "pri 0\nline 4,75 4,167\nline 12,110 12,90 40,90 40,110\nend";
  change(ctx, "picture:2", source(ctx, "picture:2").replace(/end\s*$/, walls));
  apply(door(ctx, box(6, 80, 30, 120), 2));
  apply(doorTo(ctx, 1, RIGHT, { x: 7, y: 100 }));
  const game = play(ctx);
  assert.equal(walk(game, "right", 2), 2);
  const { y } = staysIn(game, 2);
  assert.equal(y, 121, "below the door, where he can walk on");
  assert.equal(walk(game, "right", 1), 2, "he is in the open");
  assert.ok(game.engine.readState().egoX > 100);
});

test("a room without a hero gets one beside its door, who stands still", () => {
  const ctx = workspace();
  apply(prepareGuidedAddRoom(ctx, { title: "Cave" }));
  apply(prepareGuidedConnectDoor(ctx, { room: 3, destination: 1, box: box(20, 100, 60, 160) }));
  const arrival = { x: 55, y: 140, view: 0 };
  apply(prepareGuidedConnectDoor(ctx, { room: 1, destination: 3, box: LEFT, arrival }));
  const game = play(ctx);
  assert.equal(walk(game, "left", 3), 3);
  assert.deepEqual(staysIn(game, 3), { x: 61, y: 140 });
});

test("a door leads beside a start that stands inside another door of that room", () => {
  const ctx = workspace();
  change(
    ctx,
    "logic:2",
    source(ctx, "logic:2").replace("position(o0, 80, 140)", "position(o0, 8, 140)"),
  );
  const back = `if (posn(o0, 3, 100, 14, 160)) { new.room(1); }\n`;
  change(ctx, "logic:2", source(ctx, "logic:2") + back);
  apply(door(ctx, RIGHT));
  const game = play(ctx);
  assert.equal(walk(game, "right", 2), 2);
  assert.deepEqual(staysIn(game, 2), { x: 15, y: 140 });
});

test("Show code starts with the door and then shows the hero's place beside it", () => {
  const ctx = workspace();
  apply(doorTo(ctx, 1, RIGHT, { x: 8, y: 140 }));
  const back = door(ctx, LEFT, 2);
  assert.ok(back.ok);
  const code = back.showCode.find(({ key }) => key === "logic:2")!.text;
  assert.match(code, /^\/\/ @rule door-1 [\s\S]*\n\/\/ @end\n *position\(o0, 15, 140\);$/);
});

test("a room that starts the hero from variables takes doors and keeps its lines", () => {
  const ctx = workspace();
  const byVariables = "  assignn(v60, 8);\n  assignn(v61, 140);\n  position.v(o0, v60, v61);\n";
  change(ctx, "logic:2", source(ctx, "logic:2").replace(START, byVariables));
  const garden = source(ctx, "logic:2");
  apply(door(ctx, RIGHT));
  assert.equal(source(ctx, "logic:2"), garden);
  apply(door(ctx, LEFT, 2));
  assert.ok(source(ctx, "logic:2").startsWith(garden));
});

test("a rule without its end in the other room does not stop a door that leads there", () => {
  const ctx = workspace();
  const garden = source(ctx, "logic:2").replace(START, "  position(o0, 8, 140);\n");
  const back = 'if (posn(o0, 3, 100, 14, 160)) { new.room(1); }\n// @rule a "A" exit\n';
  change(ctx, "logic:2", garden + back);
  apply(door(ctx, RIGHT));
  const game = play(ctx);
  assert.equal(walk(game, "right", 2), 2);
  assert.deepEqual(staysIn(game, 2), { x: 15, y: 140 });
});

test("a door drawn back over the hero whom the first door put in a new room lets him stay", () => {
  const ctx = workspace();
  apply(prepareGuidedAddRoom(ctx, { title: "Cave" }));
  const arrival = { x: 8, y: 140, view: 0 };
  apply(prepareGuidedConnectDoor(ctx, { room: 1, destination: 3, box: RIGHT, arrival }));
  apply(prepareGuidedConnectDoor(ctx, { room: 3, destination: 1, box: LEFT }));
  const game = play(ctx);
  assert.equal(walk(game, "right", 3), 3);
  for (let cycle = 0; cycle < 20; cycle++) game.engine.tick();
  assert.equal(game.engine.readState().room, 3, "he walks on into the cave");
  assert.equal(walk(game, "left", 1), 1);
});

// Both doors on the same side: the way the hero walks out of one room leads into the door back.
const SAME_SIDE: readonly [walks: keyof typeof ARROW, drawn: Box][] = [
  ["down", box(60, 160, 100, 167)],
  ["right", box(154, 100, 159, 160)],
];
for (const hero of [7, 30])
  for (const [walks, drawn] of SAME_SIDE)
    for (const first of [1, 2])
      test(`a hero ${hero} wide who walks ${walks} between two rooms, room ${first} first, does not walk back out by himself`, () => {
        const ctx = workspace(hero);
        apply(door(ctx, drawn, first));
        apply(door(ctx, drawn, 3 - first));
        const game = play(ctx);
        for (let round = 0; round < 2; round++) {
          assert.equal(walk(game, walks, 2), 2);
          assert.deepEqual(staysIn(game, 2), { x: 80, y: 140 }, "at the start of the room");
          assert.equal(walk(game, walks, 1), 1);
          assert.deepEqual(staysIn(game, 1), { x: 80, y: 140 }, "at the start of the room");
        }
      });

test("a hero does not walk back out through a door that somebody wrote before", () => {
  const ctx = workspace();
  const back = "if (posn(o0, 60, 160, 100, 167)) { new.room(1); }\n";
  change(ctx, "logic:2", source(ctx, "logic:2") + back);
  apply(door(ctx, SAME_SIDE[0]![1]));
  const game = play(ctx);
  assert.equal(walk(game, "down", 2), 2);
  staysIn(game, 2);
  assert.equal(walk(game, "down", 1), 1);
  staysIn(game, 1);
});

const FACING: readonly [walks: keyof typeof ARROW, out: Box, back: Box][] = [
  ["right", RIGHT, LEFT],
  ["down", box(60, 160, 100, 167), box(60, 0, 100, 75)],
];
for (const [walks, out, back] of FACING)
  test(`a hero who walks ${walks} away from the door back walks on, and his rooms keep their lines`, () => {
    const ctx = workspace();
    apply(door(ctx, out));
    apply(door(ctx, back, 2));
    for (const room of [1, 2]) assert.doesNotMatch(source(ctx, `logic:${room}`), /prev_room/);
    const game = play(ctx);
    assert.equal(walk(game, walks, 2), 2);
    const { egoX, egoY } = game.engine.readState();
    for (let cycle = 0; cycle < 20; cycle++) game.engine.tick();
    const now = game.engine.readState();
    assert.equal(now.egoX - egoX + now.egoY - egoY, 20, "into the garden");
  });

test("a wall between the hero and the door back needs no other lines", () => {
  const ctx = workspace();
  const wall = "pri 0\nline 0,150 159,150\nend";
  change(ctx, "picture:2", source(ctx, "picture:2").replace(/end\s*$/, wall));
  const back = "if (posn(o0, 60, 160, 100, 167)) { new.room(1); }\n";
  change(ctx, "logic:2", source(ctx, "logic:2") + back);
  const garden = source(ctx, "logic:2");
  apply(door(ctx, SAME_SIDE[0]![1]));
  assert.equal(source(ctx, "logic:2"), garden);
});

test("a door is taken where the starting lines of a room cannot be changed", () => {
  const ctx = workspace();
  const back = "if (posn(o0, 60, 160, 100, 167)) { new.room(1); }\n";
  const shared = source(ctx, "logic:2").replace(/\n\}/, " /* as it was */ }");
  change(ctx, "logic:2", shared + back);
  const garden = source(ctx, "logic:2");
  apply(door(ctx, SAME_SIDE[0]![1]));
  assert.equal(source(ctx, "logic:2"), garden);
});
