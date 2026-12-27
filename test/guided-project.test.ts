import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  prepareGuidedAddRoom,
  prepareGuidedBoilerplate,
  prepareGuidedConnectDoor,
  prepareGuidedPlaceEgo,
  prepareGuidedPlaySound,
  prepareGuidedRespondToCommand,
  type GuidedChange,
  type GuidedFailureCode,
  type GuidedLineRange,
  type GuidedOperationKind,
  type GuidedRefusal,
  type GuidedSourcePreview,
  type PreparedGuidedOperation,
} from "../src/authoring/guidedProject.ts";
import { readInventoryObjects } from "../src/authoring/inventory.ts";
import { readProjectDocuments } from "../src/authoring/projectDocuments.ts";
import { buildLogicResource } from "../src/logic/resource.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { renameRoomTitle } from "../src/authoring/world.ts";
import type { WorkspaceAction } from "../app/src/studio/workspace/workspaceGuided.ts";
import { GuidedGame, starterGame } from "./guided-game.ts";

function mustPrepare(outcome: ReturnType<typeof prepareGuidedAddRoom>): PreparedGuidedOperation {
  assert.ok(
    outcome.ok,
    `expected a prepared operation, refused: ${outcome.ok === false ? outcome.message : ""}`,
  );
  return outcome;
}

function roomLines(source: string, marker: string): number {
  return source.split("\n").findIndex((line) => line.includes(marker)) + 1;
}

/** Names somebody gave by hand. */
function bindNames(game: GuidedGame, added: Record<string, { kind: string; num: number }>): void {
  game.write({ bindings: JSON.stringify({ ...JSON.parse(game.text("bindings")), ...added }) });
}

function twoRooms(): GuidedGame {
  const game = starterGame();
  game.add(prepareGuidedAddRoom(game, {}));
  game.add(prepareGuidedPlaceEgo(game, { room: 2, view: 0, x: 80, y: 140 }));
  return game;
}

describe("guided add room", () => {
  test("allocates the lowest free ids and prepares an ordinary room", () => {
    const game = starterGame("blank");
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Moonlit Hall" }));
    assert.deepEqual(
      [...op.affectedKeys].sort(),
      ["bindings", "logic:1", "picture:1", "world"],
      "lowest free ids on the blank seed",
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.equal(
      room,
      `// Moonlit Hall — an empty room. The new_room block runs once on room entry: draw
// the picture.
if (isset(new_room)) {
  assignn(pic_num, 1);
  load.pic(pic_num);
  draw.pic(pic_num);
  show.pic();
  accept.input();
}
`,
    );
    const pic = op.changes.find((c) => c.key === "picture:1")!.content as string;
    assert.equal(pic, `# Moonlit Hall — an empty picture. Draw on it or replace it.\nend\n`);
    const world = JSON.parse(op.changes.find((c) => c.key === "world")!.content as string);
    assert.equal(world.rooms["1"].title, "Moonlit Hall");
    assert.deepEqual(world.rooms["1"].exits, {});
    // The picture number rides a freshly allocated variable, not a shared
    // convention slot: bindings reserve pic_num at the lowest free variable.
    const bindingsChange = JSON.parse(
      op.changes.find((c) => c.key === "bindings")!.content as string,
    );
    assert.deepEqual(bindingsChange.pic_num, { kind: "variable", num: 32 });

    game.add(op);
    assert.match(game.text("logic:1"), /isset\(new_room\)/);
    game.undo();
    assert.equal(game.documents["logic:1"], undefined, "undo removes the room");
  });

  test("Tests never reserve game numbers: adding a room uses the lowest free slot", () => {
    for (const tests of [
      JSON.stringify({
        format: "monotio.agi.tests.v2",
        tests: [{ name: "Future room", room: 7, steps: [] }],
      }),
      "not json",
      Uint8Array.of(0xff, 0xfe),
    ]) {
      const game = starterGame("blank");
      for (let room = 1; room < 7; room++) game.write({ [`logic:${room}`]: "return;" });
      game.write({ tests: tests });
      const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Room seven" }));
      assert.ok(op.affectedKeys.includes("logic:7"));
      game.add(op);
      assert.deepEqual(game.documents["tests"], tests);
    }
  });

  test("a new room's PICTURE has the room's number when it is free, and else the lowest free one", () => {
    for (const [taken, picture] of [
      [[], 4],
      [[4], 1],
    ] as const) {
      const game = starterGame("blank");
      for (const room of [1, 2, 3]) game.write({ [`logic:${room}`]: "return;" });
      for (const num of taken) game.write({ [`picture:${num}`]: "end\n" });
      const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Cellar" }));
      assert.deepEqual(op.affectedKeys.filter((key) => /^(logic|picture):/.test(key)).sort(), [
        "logic:4",
        `picture:${picture}`,
      ]);
    }
  });

  test("a new room leaves a number alone that only a name reserves", () => {
    const game = starterGame();
    const bindings = JSON.parse(game.text("bindings"));
    bindings.secret_room = { kind: "logic", num: 2 };
    game.write({ bindings: JSON.stringify(bindings) });
    assert.ok(game.add(prepareGuidedAddRoom(game, {})).affectedKeys.includes("logic:3"));
  });

  test("Place hero gives a new room a runnable entry", () => {
    const game = starterGame();
    game.add(prepareGuidedAddRoom(game, {}));
    game.add(prepareGuidedPlaceEgo(game, { room: 2, view: 0, x: 76, y: 110 }));
    const room = game.text("logic:2");
    assert.match(room, /animate\.obj\(o0\);/);
    assert.match(room, /load\.view\(0\);\n {2}set\.view\(o0, 0\);/);
    assert.match(room, /position\(o0, 76, 110\);\n {2}draw\(o0\);\n {2}player\.control\(\);/);
  });

  test("the picture variable avoids slots another LOGIC already uses", () => {
    const game = starterGame();
    game.write({ "logic:9": "if (isset(f5)) {\n  assignn(v32, 1);\n}\n" });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const room = op.changes.find((c) => c.key === "logic:2")!.content as string;
    assert.match(
      room,
      /assignn\(pic_num, 2\);\n {2}load\.pic\(pic_num\);\n {2}draw\.pic\(pic_num\);/,
    );
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 33 }, "v32 stays with LOGIC 9");
  });

  test("the picture variable is the highest that no LOGIC names when one reaches variables by number", () => {
    const game = starterGame();
    game.write({ "logic:9": "lindirectn(v40, 3);\nassignn(v255, 1);\nreturn;\n" });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 254 });
  });

  test("a variable binding reservation keeps the picture variable off it", () => {
    const game = starterGame();
    bindNames(game, { coins: { kind: "variable", num: 32 } });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 33 }, "coins keeps v32");
  });

  test("the picture variable skips slots used as bare numbers or v0NN spellings", () => {
    const game = starterGame();
    // Plain numeric and leading-zero operands are equally valid var writes.
    game.write({ "logic:9": "assignn(32, 7);\nassignn(v033, 1);\nreturn;\n" });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(
      bindings.pic_num,
      { kind: "variable", num: 34 },
      "v32 (bare) and v33 (v0NN) both stay occupied",
    );
  });

  test("numbers outside state positions do not reserve variable slots", () => {
    const game = starterGame();
    // posn coordinates, a message number and an immediate value are not vars.
    game.write({
      "logic:9":
        "if (posn(o0, 20, 100, 60, 130)) {\n  print(m32);\n  assignn(v50, 32);\n}\nreturn;\n",
    });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 32 });
  });

  test("a local #define alias reserves the variable it names", () => {
    const game = starterGame();
    game.write({ "logic:9": "#define coins 32\nassignn(coins, 7);\nreturn;\n" });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 33 });
  });

  test("a local #define shadows the external binding of the same name", () => {
    const game = starterGame();
    // Binding says 33, the room's own #define says 35 — the compiler honors
    // the local one, so v32 is free and v35 is occupied.
    bindNames(game, { coins: { kind: "variable", num: 33 } });
    game.write({ "logic:9": "#define coins 35\nassignn(coins, 7);\nreturn;\n" });
    const op = mustPrepare(prepareGuidedAddRoom(game, { title: "Safe room" }));
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.pic_num, { kind: "variable", num: 32 });
  });

  test("a numeric set() in another LOGIC still reserves its flag", () => {
    const game = starterGame();
    game.write({ "logic:9": "set(32);\nreturn;\n" });
    game.add(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "wave",
        response: "You wave politely.",
      }),
    );
    const op = mustPrepare(
      prepareGuidedPlaySound(game, {
        room: 1,
        sound: 1,
        command: "wave",
      }),
    );
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.cue_done, { kind: "flag", num: 33 }, "f32 stays with LOGIC 9");
  });

  test("refuses a missing hero VIEW and a hero beside the picture", () => {
    const game = starterGame();
    game.add(prepareGuidedAddRoom(game, {}));
    const missing = prepareGuidedPlaceEgo(game, { room: 2, view: 42, x: 80, y: 140 });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.code, "missing");
      assert.equal(missing.key, "view:42");
    }
    const offscreen = prepareGuidedPlaceEgo(game, { room: 2, view: 0, x: 158, y: 100 });
    assert.equal(offscreen.ok, false);
    if (!offscreen.ok) assert.equal(offscreen.code, "invalid-input");
  });
});

describe("guided place hero", () => {
  test("rewrites only the position and the VIEW of the recognized entry block", () => {
    const game = starterGame();
    const before = game.text("logic:1");
    const op = mustPrepare(prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 100, y: 130 }));
    const after = op.changes[0]!.content as string;
    assert.equal(
      after,
      before
        .replace("load.view(hero_view)", "load.view(0)")
        .replace("set.view(o0, hero_view)", "set.view(o0, 0)")
        .replace("position(o0, 80, 140)", "position(o0, 100, 130)"),
      "nothing else changes",
    );
    assert.deepEqual(op.affectedKeys, ["logic:1"]);
    const preview = op.showCode.find((p) => p.key === "logic:1")!;
    assert.ok(
      preview.lines.some(({ start }) => start === roomLines(after, "position(o0, 100, 130)")),
    );
    assert.match(preview.text, /position\(o0, 100, 130\);/);
  });

  test("refuses an entry block without a literal ego position", () => {
    const game = starterGame();
    game.write({ "logic:1": game.text("logic:1").replace("  position(o0, 80, 140);\n", "") });
    const op = prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 10, y: 100 });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "custom-code");
      assert.equal(op.key, "logic:1");
      assert.match(op.message, /does not place the hero with plain numbers/);
    }
  });

  test("refuses a doubled or computed ego setup as custom code", () => {
    const game = starterGame();
    const doubled = game
      .text("logic:1")
      .replace("  position(o0, 80, 140);", "  position(o0, 80, 140);\n  position(o0, 10, 140);");
    game.write({ "logic:1": doubled });
    const op = prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 5, y: 140 });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "custom-code");
  });

  test("refuses an unparseable room without rewriting it", () => {
    const game = starterGame();
    game.write({ "logic:1": "if (isset(f5) {\n" });
    const op = prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 5, y: 140 });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "uncompilable");
  });

  test("refuses a position that cannot hold the hero below the horizon", () => {
    const game = starterGame();
    const op = prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 80, y: 30 });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "invalid-input");
      assert.match(op.message, /horizon/);
    }
  });
});

describe("guided respond to command", () => {
  test("adds a plain said handler and registers the new word in one change", () => {
    const game = starterGame();
    const beforeWords = parseWordsTok(game.documents["words"] as Uint8Array);
    assert.ok(!beforeWords.some((w) => w.word === "wave"));
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "wave",
        response: "You wave politely.",
      }),
    );
    assert.ok(op.affectedKeys.includes("logic:1"));
    assert.ok(op.affectedKeys.includes("words"));
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /if \(said\("wave"\)\) \{\n {2}print\("You wave politely\."\);\n\}\n$/);
    const words = JSON.parse(op.changes.find((c) => c.key === "words")!.content as string);
    const wave = words.find((e: [string, number]) => e[0] === "wave");
    assert.ok(wave, "wave is registered");
    assert.equal(wave[1], 112, "next free id after the seeded 100-111");
    for (const entry of beforeWords) {
      const kept = words.find((e: [string, number]) => e[0] === entry.word);
      assert.equal(kept?.[1], entry.id, `word '${entry.word}' keeps id ${entry.id}`);
    }
    const preview = op.showCode.find((p) => p.key === "logic:1")!;
    assert.equal(preview.lines[0]!.start, roomLines(room, 'said("wave")'));
    game.add(op);
    assert.match(game.text("logic:1"), /if \(said\("look"\)\) \{ print\("You stand/);
  });

  test("keeps existing message numbers while adding a new handler", () => {
    const game = starterGame();
    const source = game.text("logic:1");
    const classic =
      '#message 1 "The clearing."\n' + source.replace(/print\("[^"\n]*"\)/, "print(m1)");
    game.write({ "logic:1": classic });
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, { room: 1, command: "sing", response: "La la." }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /#message 1 "The clearing\."/);
    assert.match(room, /print\(m1\)/);
    assert.match(room, /said\("sing"\)/);
  });

  test("new lines go before the closing return, whatever stands on its line", () => {
    for (const [before, rest] of [
      ["", "return;\n"],
      ["  ", "return; // The end\n"],
      ["set(f60); ", "return;"],
      ["set(f60); /* Bye */ ", "return; // The end\n"],
      ["/* Two\n   lines */ ", "return;\n"],
      ["done: ", "return;\n"],
      ['#message 9 "Bye" ', "return;\n"],
    ] as const) {
      const game = twoRooms();
      const rooms = ["logic:1", "logic:2"].map((key) => {
        const body = `${game.text(key)}// My own note\n`;
        game.write({ [key]: body + before + rest });
        return { key, body };
      });
      const own = before.trim() === "";
      const written = (op: PreparedGuidedOperation, key: string, first: string, last: string) => {
        const source = op.changes.find((change) => change.key === key)!.content as string;
        const body = rooms.find((room) => room.key === key)!.body;
        const at = source.indexOf(first);
        assert.equal(source.slice(0, at), own ? body : `${body}${before}\n`);
        assert.equal(
          source.slice(source.lastIndexOf(last) + last.length),
          (own ? before : "") + rest,
        );
      };
      const reply = prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "wave",
        response: "You wave.",
      });
      written(mustPrepare(reply), "logic:1", 'if (said("wave"))', 'print("You wave.");\n}\n');
      const door = prepareGuidedConnectDoor(game, {
        room: 2,
        destination: 1,
        box: { x1: 70, y1: 150, x2: 90, y2: 167 },
      });
      written(mustPrepare(door), "logic:2", "// @rule door-1", "// @end\n");
    }
  });

  test("a new answer rewrites only inline reply text and keeps other handlers", () => {
    const game = starterGame();
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "look",
        response: "A quiet clearing.",
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /if \(said\("look"\)\) \{ print\("A quiet clearing\."\); \}/);
    assert.match(room, /said\("listen"\)/);
    assert.equal(op.affectedKeys.includes("words"), false, "no reseeded vocabulary");
  });

  test("a new answer rewrites only the reply text and keeps its message number", () => {
    const game = starterGame();
    const source = game.text("logic:1");
    const classic =
      '#message 1 "The clearing."\n' + source.replace(/print\("[^"\n]*"\)/, "print(m1)");
    game.write({ "logic:1": classic });
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "look",
        response: "A quiet clearing.",
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /#message 1 "A quiet clearing\."/);
    assert.match(room, /if \(said\("look"\)\) \{ print\(m1\); \}/);
    assert.equal(op.affectedKeys.includes("words"), false, "no reseeded vocabulary");
  });

  test("a shorter literal handler does not block a longer command", () => {
    const game = starterGame();
    // said("look") must consume the whole command: a trailing 'north' leaves
    // it unmatched, so the new handler answers the longer command.
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "look north",
        response: "Trees.",
      }),
    );
    game.add(op);
    const room = game.text("logic:1");
    assert.match(room, /if \(said\("look"\)\) \{ print\("You stand/);
    assert.match(room, /if \(said\("look", "north"\)\) \{\n {2}print\("Trees\."\);\n\}\n$/);
  });

  test("refuses a command an existing wildcard or rest-of-line handler consumes", () => {
    const game = starterGame();
    let current = 'said("look")';
    const rewrite = (pattern: string) => {
      const source = game.text("logic:1");
      game.write({ "logic:1": source.replace(current, pattern) });
      current = pattern;
    };
    const refuses = (command: string) => {
      const op = prepareGuidedRespondToCommand(game, { room: 1, command, response: "Trees." });
      assert.equal(op.ok, false, `'${command}' must conflict against ${current}`);
      if (!op.ok) assert.equal(op.code, "conflict");
    };
    // said(100, 1) is 'look' plus any one word — a same-length wildcard match.
    rewrite("said(100, 1)");
    refuses("look north");
    // said(100, 9999) ends at the rest-of-line terminator on this profile.
    rewrite("said(100, 9999)");
    refuses("look north forest");
    // The assembler's "*" spelling resolves to the same any-word operand.
    rewrite('said("look", "*")');
    refuses("look north");
  });

  test("refuses filler-only commands and oversized replies", () => {
    const game = starterGame();
    const filler = prepareGuidedRespondToCommand(game, { room: 1, command: "!!!", response: "x" });
    assert.equal(filler.ok, false);
    if (!filler.ok) assert.equal(filler.code, "invalid-input");
    const long = prepareGuidedRespondToCommand(game, {
      room: 1,
      command: "wave",
      response: "x".repeat(600),
    });
    assert.equal(long.ok, false);
    if (!long.ok) assert.equal(long.code, "invalid-input");
  });

  test("escapes quotes and control characters into an authentic message", () => {
    const game = starterGame();
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "shout",
        response: 'He said "stop"\nnow.',
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /print\("He said \\"stop\\"\\nnow\."\);/);
  });
});

describe("guided connect door", () => {
  test("writes an annotated posn/new.room exit, and the door back where the hero stands", () => {
    const game = twoRooms();
    const there = mustPrepare(
      prepareGuidedConnectDoor(game, {
        room: 1,
        destination: 2,
        box: { x1: 70, y1: 150, x2: 90, y2: 167 },
        arrival: { x: 100, y: 140 },
      }),
    );
    assert.deepEqual([...there.affectedKeys].sort(), ["logic:1", "logic:2", "world"]);
    game.add(there);
    game.add(
      prepareGuidedConnectDoor(game, {
        room: 2,
        destination: 1,
        box: { x1: 90, y1: 150, x2: 110, y2: 167 },
        arrival: { x: 60, y: 140 },
      }),
    );
    const room1 = game.text("logic:1");
    assert.match(
      room1,
      /\/\/ @rule door-2 "To room 2" exit\nif \(posn\(o0, 70, 150, 90, 167\)\) \{\n {2}new\.room\(2\);\n\}\n\/\/ @end\n$/,
    );
    const room2 = game.text("logic:2");
    assert.match(
      room2,
      /\/\/ @rule door-1 "To room 1" exit\nif \(posn\(o0, 90, 150, 110, 167\)\) \{\n {2}new\.room\(1\);\n\}\n\/\/ @end\n$/,
    );
    assert.match(
      room2,
      /if \(equaln\(prev_room, 1\)\) \{\n {4}position\(o0, 100, 140\);\n {4}assignn\(ego_direction, 0\);\n {2}\}/,
    );
    // The hero who comes back stands still too, so the first door cannot take him again.
    assert.match(
      room1,
      /if \(equaln\(prev_room, 2\)\) \{\n {4}position\(o0, 60, 140\);\n {4}assignn\(ego_direction, 0\);\n {2}\}/,
    );
    const world = JSON.parse(game.text("world"));
    assert.equal(world.rooms["1"].title, "Meadow");
    assert.equal(world.rooms["1"].exits["door-2"], 2);
    assert.equal(world.rooms["2"].exits["door-1"], 1);
  });

  test("a door into a room without a hero puts one where it leads", () => {
    const game = starterGame();
    game.add(prepareGuidedAddRoom(game, { title: "Cave" }));
    const door = {
      room: 1,
      destination: 2,
      box: { x1: 140, y1: 100, x2: 159, y2: 160 },
    };
    const op = mustPrepare(
      prepareGuidedConnectDoor(game, { ...door, arrival: { x: 20, y: 130, view: 0 } }),
    );
    const cave = op.changes.find((c) => c.key === "logic:2")!.content as string;
    assert.match(
      cave,
      / {2}load\.view\(0\);\n {2}set\.view\(o0, 0\);\n {2}position\(o0, 20, 130\);\n {2}draw\(o0\);/,
    );
    assert.doesNotMatch(cave, /prev_room/, "the arrival is the room's own start");
    // The room has its hero now: a second door leaves the hero alone and lands beside it.
    game.add(op);
    const second = mustPrepare(
      prepareGuidedConnectDoor(game, {
        ...door,
        box: { x1: 0, y1: 100, x2: 10, y2: 160 },
        arrival: { x: 90, y: 130, view: 0 },
      }),
    );
    const again = second.changes.find((c) => c.key === "logic:2")!.content as string;
    assert.equal(again.match(/draw\(o0\);/g)?.length, 1);
    assert.match(again, /if \(equaln\(prev_room, 1\)\) \{\n {4}position\(o0, 90, 130\);/);
  });

  test("connects arbitrary resource ids", () => {
    const game = starterGame("boilerplate");
    game.write({ "logic:37": "if (isset(new_room)) {\n  accept.input();\n}\n" });
    const op = mustPrepare(
      prepareGuidedConnectDoor(game, {
        room: 1,
        destination: 37,
        box: { x1: 0, y1: 150, x2: 20, y2: 167 },
      }),
    );
    assert.match(op.changes.find((c) => c.key === "logic:1")!.content as string, /new\.room\(37\)/);
    assert.ok(op.affectedKeys.includes("logic:1"));
    assert.ok(
      !op.affectedKeys.includes("logic:37"),
      "one-way connection leaves the destination alone",
    );
  });

  test("refuses a missing destination, a malformed box and a duplicated doorway", () => {
    const game = starterGame();
    const missing = prepareGuidedConnectDoor(game, {
      room: 1,
      destination: 9,
      box: { x1: 0, y1: 0, x2: 10, y2: 10 },
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "missing");
    const bad = prepareGuidedConnectDoor(game, {
      room: 1,
      destination: 2,
      box: { x1: 90, y1: 0, x2: 10, y2: 10 },
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "invalid-input");
  });

  test("a doorway drawn over the room's own start moves the hero beside it", () => {
    const game = twoRooms();
    const op = mustPrepare(
      prepareGuidedConnectDoor(game, {
        room: 1,
        destination: 2,
        box: { x1: 60, y1: 120, x2: 100, y2: 150 },
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /position\(o0, 59, 140\);/);
  });

  test("refuses the same doorway twice rather than shadowing it", () => {
    const game = twoRooms();
    game.add(
      prepareGuidedConnectDoor(game, {
        room: 1,
        destination: 2,
        box: { x1: 70, y1: 150, x2: 90, y2: 167 },
      }),
    );
    const op = prepareGuidedConnectDoor(game, {
      room: 1,
      destination: 2,
      box: { x1: 70, y1: 150, x2: 90, y2: 167 },
    });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "conflict");
  });

  test("refuses a room whose rule annotations are already broken", () => {
    const game = twoRooms();
    const broken = game.text("logic:1") + '// @rule stray "Stray" exit\n';
    game.write({ "logic:1": broken });
    const op = prepareGuidedConnectDoor(game, {
      room: 1,
      destination: 2,
      box: { x1: 70, y1: 150, x2: 90, y2: 167 },
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "custom-code");
      assert.match(op.message, /no @end/);
    }
  });
});

describe("world metadata keeps the names the creator gave", () => {
  test("a door never resets the title or description of either room", () => {
    const game = starterGame();
    game.add(prepareGuidedAddRoom(game, {}));
    // The creator renamed the new room and wrote a description for room 1.
    const world = JSON.parse(game.text("world"));
    world.rooms["1"] = {
      title: "Meadow",
      description: "Where the path begins.",
      exits: world.rooms["1"]?.exits ?? {},
    };
    world.rooms["2"] = { ...world.rooms["2"], title: "Forest", description: "Dense pines." };
    game.write({ world: JSON.stringify(world) });
    const op = mustPrepare(
      prepareGuidedConnectDoor(game, {
        room: 1,
        destination: 2,
        box: { x1: 70, y1: 150, x2: 90, y2: 167 },
      }),
    );
    const changed = JSON.parse(op.changes.find((c) => c.key === "world")!.content as string);
    assert.equal(changed.rooms["1"].title, "Meadow");
    assert.equal(changed.rooms["1"].description, "Where the path begins.");
    assert.equal(changed.rooms["2"].title, "Forest", "the door keeps the room's own name");
    assert.equal(changed.rooms["2"].description, "Dense pines.");
    assert.equal(changed.rooms["1"].exits["door-2"], 2);
  });

  test("add a room keeps exits and descriptions the world already planned", () => {
    const game = starterGame();
    const rooms = {
      "1": { title: "Meadow", description: "", exits: {} },
      "2": {
        title: "Planned annex",
        description: "Reached from the meadow.",
        exits: { "door-1": 1 },
      },
    };
    game.write({ world: JSON.stringify({ rooms, facts: {}, quests: {} }) });
    const op = mustPrepare(prepareGuidedAddRoom(game, {}));
    const changed = JSON.parse(op.changes.find((c) => c.key === "world")!.content as string);
    assert.deepEqual(changed.rooms["2"].exits, { "door-1": 1 }, "planned exits survive");
    assert.equal(changed.rooms["1"].title, "Meadow", "the first room's name is untouched");
  });

  test("renaming a room keeps its exits, description, facts and quests", () => {
    const world = {
      rooms: {
        "1": {
          title: "Room 1",
          description: "Where the path begins.",
          exits: { "door-2": 2 },
        },
      },
      facts: { intro: "Seen the sign." },
      quests: { main: { description: "Leave the meadow", requires: [] } },
    };
    const renamed = renameRoomTitle(world, 1, "Meadow");
    assert.deepEqual(renamed, {
      ...world,
      rooms: { "1": { ...world.rooms["1"], title: "Meadow" } },
    });
    assert.equal(world.rooms["1"]!.title, "Room 1", "the input world is not mutated");
  });
});

describe("guided play sound", () => {
  test("binds a cue to an existing command handler and shows completion handling", () => {
    const game = starterGame();
    game.add(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "wave",
        response: "You wave politely.",
      }),
    );
    const op = mustPrepare(
      prepareGuidedPlaySound(game, {
        room: 1,
        sound: 1,
        command: "wave",
      }),
    );
    assert.deepEqual([...op.affectedKeys].sort(), ["bindings", "logic:1"]);
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    // The cue starts before the modal print window opens, matching the seeded convention.
    assert.match(
      room,
      /if \(said\("wave"\)\) \{\n {2}load\.sound\(1\);\n {2}sound\(1, cue_done\);\n {2}print\("You wave politely\."\);\n\}/,
    );
    assert.match(room, /if \(isset\(cue_done\)\) \{\n {2}reset\(cue_done\);\n\}\n$/);
    const preview = op.showCode.find((p) => p.key === "logic:1")!;
    assert.equal(
      preview.text,
      [
        "  load.sound(1);",
        "  sound(1, cue_done);",
        "if (isset(cue_done)) {",
        "  reset(cue_done);",
        "}",
      ].join("\n"),
    );
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.equal(bindings.cue_done.kind, "flag");
    assert.equal(bindings.cue_done.num, 32, "lowest free flag above the interpreter-owned band");
    assert.equal(bindings.chime_done.num, 204, "seeded reservations untouched");
    game.add(op);
  });

  test("refuses a command handler that already owns the sound channel", () => {
    const game = starterGame();
    const op = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 1,
      command: "listen",
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "conflict");
      assert.match(op.message, /already plays a sound/);
    }
  });

  test("refuses a missing sound, and answers a sentence that the room does not know", () => {
    const game = starterGame();
    const noSound = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 7,
      command: "listen",
    });
    assert.equal(noSound.ok, false);
    if (!noSound.ok) {
      assert.equal(noSound.code, "missing");
      assert.equal(noSound.key, "sound:7");
    }
    game.add(prepareGuidedPlaySound(game, { room: 1, sound: 1, command: "zzyzx" }));
    assert.match(game.text("logic:1"), /if \(said\("zzyzx"\)\) \{\n {2}load\.sound\(1\);/);
    assert.ok(game.words().has("zzyzx"));
  });
});

describe("guided operation surface", () => {
  test("freeform edits elsewhere survive a guided change byte for byte", () => {
    const game = starterGame();
    const boot = game.text("logic:0") + "\n// custom note\n";
    game.write({ "logic:0": boot });
    game.add(prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 90, y: 140 }));
    assert.match(game.text("logic:1"), /position\(o0, 90, 140\)/);
    assert.equal(game.text("logic:0"), boot, "unrelated custom source is preserved");
  });

  test("exposes the reviewable contract the caller renders", () => {
    const game = starterGame();
    const op = mustPrepare(prepareGuidedPlaceEgo(game, { room: 1, view: 0, x: 90, y: 140 }));
    const kind: GuidedOperationKind = op.kind;
    assert.equal(kind, "place-ego");
    const changes: readonly GuidedChange[] = op.changes;
    const previews: readonly GuidedSourcePreview[] = op.showCode;
    const ranges: readonly GuidedLineRange[] = previews.flatMap((p) => p.lines);
    assert.ok(changes.length > 0 && ranges.length > 0);
    assert.ok(ranges.every((r) => r.start >= 1 && r.end >= r.start));

    const refusal = prepareGuidedPlaceEgo(game, { room: 9, view: 0, x: 90, y: 140 });
    assert.equal(refusal.ok, false);
    if (!refusal.ok) {
      const failure: GuidedRefusal = refusal;
      const code: GuidedFailureCode = failure.code;
      assert.equal(code, "missing");
    }
  });
});

test("a call with a name that every object has is an ordinary mistake", () => {
  for (const name of ["constructor", "toString", "__proto__"])
    for (const call of [`${name}(v40);`, `if (${name}(f40)) { return; }`]) {
      const game = starterGame();
      game.write({ "logic:3": `${call}\nreturn;` });
      const result = prepareGuidedPlaySound(game, { room: 3, sound: 1, command: "wave" });
      assert.match(
        result.ok ? "accepted" : result.message,
        new RegExp(`^Cannot compile logic:3: Line 1: There is no .*'${name}'`),
      );
    }
});

describe("a form beside a LOGIC that somebody still types in", () => {
  const FORMS: WorkspaceAction[] = [
    { kind: "add-room", title: "Attic" },
    { kind: "make-room", key: "picture:1" },
    { kind: "place-ego", room: 1, view: 0, x: 90, y: 140 },
    { kind: "response", room: 1, command: "wave", response: "You wave." },
    { kind: "door", room: 1, destination: 2, x1: 0, y1: 100, x2: 10, y2: 160 },
    { kind: "add-item", room: 1, name: "key", x: 60, y: 140, response: "Yours." },
    { kind: "play-sound", room: 1, sound: 1, command: "wave" },
    { kind: "play-sound", room: 1, sound: 0, command: "wave", preset: "discovery" },
    { kind: "boilerplate", part: "menus" },
    { kind: "boilerplate", part: "game-over" },
    { kind: "boilerplate", part: "score" },
  ];
  const HALF_TYPED = ["if (isset(f5)) {\n  set(", 'print("Hel', "nonsense(v40, 3);\nreturn;\n"];

  test("every form does its work, and the game builds once that LOGIC is finished", () => {
    for (const text of HALF_TYPED)
      for (const form of FORMS) {
        const game = twoRooms();
        game.write({ "logic:9": text });
        const op = game.prepare(form);
        assert.ok(op.ok, `${form.kind} beside ${text}: ${op.ok ? "" : op.message}`);
        assert.ok(!op.affectedKeys.includes("logic:9"));
        game.write(Object.fromEntries(op.changes.map(({ key, content }) => [key, content])));
        assert.equal(game.text("logic:9"), text, "the typed text stays");
        game.add({ ...op, changes: [{ key: "logic:9", content: "return;" }] });
      }
  });

  test("a form takes no number and no name that the unfinished text has", () => {
    const beside = (text: string, form: WorkspaceAction) => {
      const game = twoRooms();
      game.write({ "logic:9": text });
      const op = game.prepare(form);
      assert.ok(op.ok, op.ok ? "" : op.message);
      const made = op.changes.map(({ key }) => key).filter((key) => /:/.test(key));
      const change = op.changes.find(({ key }) => key === "bindings");
      const names = change ? JSON.parse(change.content as string) : {};
      return { made, names };
    };
    const [attic, , , , , thing, wave, coin] = FORMS as [WorkspaceAction, ...WorkspaceAction[]];
    assert.deepEqual(beside("new.room(3); load.pic(v4", attic).made, ["logic:5", "picture:5"]);
    assert.deepEqual(beside("load.view(1", thing!).made, ["logic:1", "view:2"]);
    assert.deepEqual(beside("sound(2", coin!).made, ["logic:1", "sound:3"]);
    assert.deepEqual(beside("set(f255); set(254", wave!).names.cue_done, {
      kind: "flag",
      num: 253,
    });
    const named = beside("set(cue_done", wave!).names;
    assert.equal(named.cue_done, undefined);
    assert.equal(named.cue_done_2.kind, "flag");
  });

  test("a form still needs a room and a door's other side that it can read", () => {
    const why = (key: string, form: WorkspaceAction) => {
      const game = twoRooms();
      game.write({ [key]: `${game.text(key)}\nif (` });
      const op = game.prepare(form);
      return op.ok ? "accepted" : op.message;
    };
    for (const form of FORMS.filter((action) => "room" in action))
      assert.match(why("logic:1", form), /^LOGIC 1 does not parse as written: Line \d+/);
    assert.match(why("logic:2", FORMS[4]!), /^LOGIC 2 does not parse as written: Line \d+/);
  });

  test("a thing waits when the unfinished text may use its numbers", () => {
    const why = (key: string, more: (next: number) => string) => {
      const game = twoRooms();
      const next = readInventoryObjects(game.files["OBJECT"], PROFILES[game.profileId]).length;
      game.write({ [key]: `${game.documents[key] ?? ""}\n${more(next)}` });
      const op = game.prepare(FORMS[5]!);
      return op.ok ? "accepted" : op.message;
    };
    const waits = (num: number) => `LOGIC ${num} has a mistake. Fix it, then try again.`;
    assert.equal(
      why("logic:9", (next) => `get(i${next}`),
      waits(9),
      "it names the new object",
    );
    assert.equal(
      why("logic:0", () => "animate.obj("),
      waits(0),
      "it runs in this room",
    );
    assert.equal(
      why("logic:2", () => "animate.obj("),
      "accepted",
      "another room has its own",
    );
  });
});

describe("the VIEW and the SOUND that a form makes get a number that is free", () => {
  const thing: WorkspaceAction = {
    kind: "add-item",
    room: 1,
    name: "key",
    x: 60,
    y: 140,
    response: "Yours.",
  };
  const cue: WorkspaceAction = {
    kind: "play-sound",
    room: 1,
    sound: 0,
    command: "wave",
    preset: "discovery",
  };
  // The starter game has VIEW 0 and SOUND 1.
  const made = (game: GuidedGame) =>
    [thing, cue].map((form) => {
      const op = game.prepare(form);
      assert.ok(op.ok, op.ok ? "" : op.message);
      return op.changes.map(({ key }) => key).find((key) => /^(view|sound):/.test(key));
    });

  test("not one that a name has", () => {
    const game = starterGame();
    assert.deepEqual(made(game), ["view:1", "sound:2"]);
    bindNames(game, { lamp_view: { kind: "view", num: 1 }, bell: { kind: "sound", num: 2 } });
    assert.deepEqual(made(game), ["view:2", "sound:3"]);
  });

  test("not one that a LOGIC names, such as that of a VIEW just deleted", () => {
    const game = starterGame();
    game.write({ "logic:9": "load.view(1);\nload.sound(2);\nreturn;" });
    assert.deepEqual(made(game), ["view:2", "sound:3"]);
  });

  test("not a damaged one of an imported game", () => {
    const { files: good, profileId } = starterGame();
    const files = { ...good };
    for (const [name, num] of [
      ["VIEWDIR", 1],
      ["SNDDIR", 2],
    ] as const) {
      files[name] = new Uint8Array(files[name]!);
      files[name].set([0x30, 0, 0], num * 3); // It points into a file that is not there.
    }
    const { documents } = readProjectDocuments({ files, profileId });
    assert.deepEqual(made(new GuidedGame({ documents, files, profileId })), ["view:2", "sound:3"]);
  });

  test("a thing still works in a game with a damaged LOGIC", () => {
    const container = starterGame().container();
    container.putResource("logic", 9, buildLogicResource(Uint8Array.of(3), []));
    const files = Object.fromEntries(container.files);
    const { profileId } = starterGame();
    const { documents } = readProjectDocuments({ files, profileId });
    const op = new GuidedGame({ documents, files, profileId }).prepare(thing);
    assert.ok(op.ok, op.ok ? "" : op.message);
    assert.ok(op.changes.some(({ key }) => key === "view:1"));
  });
});

test("an unnamed room follows its number and room allocation includes 255", () => {
  const game = starterGame("blank");
  const unnamed = mustPrepare(prepareGuidedAddRoom(game, { title: "" }));
  const world = JSON.parse(
    unnamed.changes.find((change) => change.key === "world")!.content as string,
  );
  assert.equal(world.rooms["1"].title, "Room 1");
  assert.equal(world.rooms["1"].titleIsDefault, true);
  const rooms = Array.from({ length: 254 }, (_, index) => index + 1);
  game.write(
    Object.fromEntries(
      rooms.flatMap((room) => [
        [`logic:${room}`, "return;"],
        [`picture:${room}`, "end"],
      ]),
    ),
  );
  const last = mustPrepare(prepareGuidedAddRoom(game, { title: "Last room" }));
  assert.ok(last.affectedKeys.includes("logic:255"));
  assert.ok(last.affectedKeys.includes("picture:255"));
});

test("ready parts use the lowest free number after world reservations", () => {
  const game = starterGame("blank");
  const world = {
    rooms: { "1": { title: "Planned room", description: "", exits: {} } },
    facts: {},
    quests: {},
  };
  game.write({ world: JSON.stringify(world) });
  const score = mustPrepare(prepareGuidedBoilerplate(game, { part: "score" }));
  assert.ok(score.affectedKeys.includes("logic:2"));
  assert.ok(!score.affectedKeys.includes("logic:255"));
});

test("guided room sources follow a creator's reserved-slot name", () => {
  const game = starterGame("blank");
  bindNames(game, { entered: { kind: "flag", num: 5 } });
  const operation = mustPrepare(prepareGuidedAddRoom(game, { title: "Hall" }));
  const source = operation.changes.find((change) => change.key === "logic:1")!.content as string;
  assert.match(source, /isset\(entered\)/);
});
