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
