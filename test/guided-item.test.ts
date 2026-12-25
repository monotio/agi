import { test } from "node:test";
import assert from "node:assert/strict";
import { buildObjectFile } from "../src/authoring/inventory.ts";
import { readProjectDocuments } from "../src/authoring/projectDocuments.ts";
import { ProjectDraft } from "../src/authoring/projectDraft.ts";
import { compileProjectSelection } from "../src/authoring/projectSelection.ts";
import { createStarterProject } from "../src/authoring/starterProject.ts";
import {
  prepareGuidedAddRoom,
  prepareGuidedItem,
  prepareGuidedPlaceEgo,
  type GuidedContext,
  type GuidedOutcome,
} from "../src/authoring/guidedProject.ts";
import { openContainer } from "../src/container/container.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";

const ENTER = 0x0d;
const KEY = {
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
function workspace(): GuidedContext {
  const project = createStarterProject("starter");
  const files = Object.fromEntries(project.files());
  const sources: Record<string, string> = {};
  for (const [num, source] of project.sources.logics) sources[`logic:${num}`] = source;
  for (const [num, source] of project.sources.pictures) sources[`picture:${num}`] = source;
  const read = readProjectDocuments({
    files,
    profileId: project.profileId,
    sources,
    bindings: project.bindings,
  });
  assert.deepEqual(read.diagnostics, []);
  const draft = new ProjectDraft(read.documents);
  const drawn = {
    width: 8,
    height: 8,
    transparentColor: 15,
    pixels: Array(64).fill(14),
  };
  draft.apply(
    draft.propose(draft.capture(), "Draw a key", [
      {
        key: "view:1",
        content: JSON.stringify({ loops: [{ cels: [drawn] }] }),
      },
    ]),
  );
  return { draft, files, profileId: project.profileId };
}
function write(ctx: GuidedContext, key: string, content: string | Uint8Array): void {
  ctx.draft.apply(ctx.draft.propose(ctx.draft.capture(), key, [{ key, content }]));
}
function add(ctx: GuidedContext, outcome: GuidedOutcome): string {
  assert.ok(outcome.ok, outcome.ok ? "" : outcome.message);
  outcome.apply();
  return ctx.draft.capture().read("logic:1")!.content as string;
}
function play(ctx: GuidedContext) {
  const built = compileProjectSelection({
    ...ctx,
    keys: ctx.draft.dirtyKeys(),
  });
  const files = built.compiled.files();
  const words = new Map(parseWordsTok(files.get("WORDS.TOK")!).map(({ word, id }) => [word, id]));
  const profile = PROFILES[ctx.profileId];
  const host = new Host();
  const engine = new Engine(openContainer(files, { profile }), host, words, {
    profile,
  });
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
  const ctx = workspace();
  const room = add(ctx, prepareGuidedItem(ctx, KEY));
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
  assert.deepEqual(JSON.parse(ctx.draft.capture().read("inventory")!.content as string), [
    { name: "key", startingRoom: 1 },
  ]);

  const { engine, type } = play(ctx);
  const lying = () => engine.readObjects().find(({ num }) => num === 1);
  assert.deepEqual([lying()?.view, lying()?.x, lying()?.y], [1, 110, 120]);
  assert.equal(type("pick up key"), "You take the key.", "pick up means the same as get");
  assert.equal(lying(), undefined, "the drawing leaves the screen");
  assert.equal(type("get key"), "You see no key here.");
  assert.equal(type("take key"), "You see no key here.", "take means the same as get");
});

test("a thing works in a room that jumps to a label on its closing line", () => {
  const ctx = workspace();
  const room = ctx.draft.capture().read("logic:1")!.content as string;
  write(ctx, "logic:1", `${room}goto done;\ndone: return;\n`);
  add(ctx, prepareGuidedItem(ctx, KEY));
  assert.equal(play(ctx).type("get key"), "You take the key.");
});

test("two things in a room keep apart, and one high up stays where it was put", () => {
  const ctx = workspace();
  add(ctx, prepareGuidedItem(ctx, KEY));
  const room = add(
    ctx,
    prepareGuidedItem(ctx, {
      ...KEY,
      name: "gold coin",
      x: 20,
      y: 60,
      response: "Shiny.",
    }),
  );
  assert.match(
    room,
    /position\(o2, 20, 60\);\n {2}ignore\.objs\(o2\);\n {2}ignore\.horizon\(o2\);/,
  );
  assert.match(room, /said\("get", "gold", "coin"\)[^}]*get\(i1\);\n {4}erase\(o2\);/);
  const { engine, type } = play(ctx);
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
    const ctx = workspace();
    write(ctx, "logic:8", compile(inner));
    write(ctx, "logic:9", compile(shared));
    const room = ctx.draft.capture().read("logic:1")!.content as string;
    write(ctx, "logic:1", `${room}call(9);\n`);
    assert.match(add(ctx, prepareGuidedItem(ctx, KEY)), /draw\(o3\);/);
  }
});

test("a room can get its thing first and its hero afterwards", () => {
  const ctx = workspace();
  const added = prepareGuidedAddRoom(ctx, { title: "Cave" });
  assert.ok(added.ok);
  added.apply();
  add(ctx, prepareGuidedItem(ctx, { ...KEY, room: 2 }));
  const hero = prepareGuidedPlaceEgo(ctx, { room: 2, view: 0, x: 80, y: 140 });
  assert.ok(hero.ok, hero.ok ? "" : hero.message);
});

test("a thing that cannot work is refused with the reason, and nothing changes", () => {
  const ctx = workspace();
  add(ctx, prepareGuidedItem(ctx, KEY));
  const before = ctx.draft.capture().revision;
  const refusal = (change: Partial<typeof KEY>) => {
    const outcome = prepareGuidedItem(ctx, { ...KEY, name: "coin", ...change });
    return outcome.ok ? "accepted" : outcome.message;
  };
  assert.equal(refusal({ name: "key" }), "OBJECTS already has a key. Choose another name.");
  assert.match(refusal({ name: "!" }), /^Name the thing with one to four plain words/);
  assert.match(refusal({ x: 156 }), /^The coin is 8 × 8 pixels and does not fit/);
  assert.match(refusal({ view: 9 }), /^VIEW 9 has no drawable cel/);
  assert.match(refusal({ response: " " }), /^Response must be/);
  assert.equal(ctx.draft.capture().revision, before);
});

test("an object that lies unseen in the room gets its drawing, and no second object", () => {
  const ctx = workspace();
  const objects = JSON.stringify([
    { name: "Key", startingRoom: 1 },
    { name: "Wizard's staff", startingRoom: 1 },
  ]);
  write(ctx, "inventory", objects);
  add(ctx, prepareGuidedItem(ctx, KEY));
  const room = add(ctx, prepareGuidedItem(ctx, { ...KEY, name: "Wizard's staff" }));
  assert.match(room, /get\(i0\);[^]*get\(i1\);/);
  assert.equal(ctx.draft.capture().read("inventory")?.content, objects);
  const again = prepareGuidedItem(ctx, KEY);
  assert.equal(again.ok ? "" : again.message, "OBJECTS already has a key. Choose another name.");
});

test("a game opened from its AGI files keeps every object it has", () => {
  const ctx = workspace();
  const objects = [
    { name: "?", startingRoom: 0 },
    { name: "Lamp", startingRoom: 255 },
    { name: "Rope", startingRoom: 7 },
  ];
  write(ctx, "inventory", buildObjectFile(objects, PROFILES[ctx.profileId]));
  const room = add(ctx, prepareGuidedItem(ctx, KEY));
  assert.match(room, /get\(i3\);/);
  assert.deepEqual(JSON.parse(ctx.draft.capture().read("inventory")!.content as string), [
    ...objects,
    { name: "key", startingRoom: 1 },
  ]);
  const lamp = prepareGuidedItem(ctx, { ...KEY, name: "lamp" });
  assert.equal(lamp.ok ? "" : lamp.message, "OBJECTS already has a lamp. Choose another name.");
});

test("a room whose LOGIC stops as the hero enters is refused, for the thing would never show", () => {
  const ctx = workspace();
  const room = ctx.draft.capture().read("logic:1")!.content as string;
  const stops = room.replace("  accept.input();\n}", "  accept.input();\n  return;\n}");
  assert.notEqual(stops, room);
  write(ctx, "logic:1", stops);
  const outcome = prepareGuidedItem(ctx, KEY);
  assert.equal(
    outcome.ok ? "accepted" : outcome.message,
    "This room's LOGIC stops early when the hero enters. Add the thing in the LOGIC.",
  );
});
