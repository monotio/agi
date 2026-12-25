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
  type GuidedCueTarget,
  type GuidedFailureCode,
  type GuidedLineRange,
  type GuidedOutcome,
  type GuidedOperationKind,
  type GuidedRefusal,
  type GuidedSourcePreview,
  type PreparedGuidedOperation,
} from "../src/authoring/guidedProject.ts";
import { parseWordsTok } from "../src/logic/words.ts";
import { renameRoomTitle } from "../src/authoring/world.ts";
import { starterGame, type GuidedGame } from "./guided-game.ts";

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
  game.add(prepareGuidedAddRoom(game, { egoView: "hero_view" }));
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

  test("honors explicit ids and names bindings only when asked", () => {
    const game = starterGame("blank");
    const op = mustPrepare(
      prepareGuidedAddRoom(game, {
        logicId: 37,
        pictureId: 91,
        roomName: "hall",
        pictureName: "hall_pic",
      }),
    );
    assert.ok(op.affectedKeys.includes("logic:37"));
    assert.ok(op.affectedKeys.includes("picture:91"));
    assert.match(
      op.changes.find((c) => c.key === "logic:37")!.content as string,
      /assignn\(pic_num, hall_pic\)/,
    );
    game.add(op);
    const bindings = JSON.parse(game.text("bindings"));
    assert.deepEqual(bindings.hall, { kind: "logic", num: 37 });
    assert.deepEqual(bindings.hall_pic, { kind: "picture", num: 91 });
    assert.equal(bindings.pic_num.kind, "variable");
    assert.ok(bindings.pic_num.num >= 32, "a free slot above the interpreter band");
  });

  test("refuses occupied and out-of-range ids precisely", () => {
    const game = starterGame();
    const occupied = prepareGuidedAddRoom(game, { logicId: 1 });
    assert.equal(occupied.ok, false);
    if (!occupied.ok) {
      assert.equal(occupied.code, "occupied");
      assert.equal(occupied.key, "logic:1");
    }
    const bad = prepareGuidedAddRoom(game, { logicId: 0 });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "invalid-input");
  });

  test("refuses an id only reserved by a binding, not a document", () => {
    const game = starterGame();
    const bindings = JSON.parse(game.text("bindings"));
    bindings.secret_room = { kind: "logic", num: 37 };
    game.write({ bindings: JSON.stringify(bindings) });
    const op = prepareGuidedAddRoom(game, { logicId: 37 });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "occupied");
  });

  test("places a supplied existing view as the hero with a runnable entry", () => {
    const game = starterGame();
    const op = mustPrepare(
      prepareGuidedAddRoom(game, { egoView: "hero_view", spawn: { x: 76, y: 110 } }),
    );
    const room = op.changes.find((c) => c.key === "logic:2")!.content as string;
    assert.match(room, /animate\.obj\(o0\);/);
    assert.match(room, /load\.view\(hero_view\);\n {2}set\.view\(o0, hero_view\);/);
    assert.match(room, /position\(o0, 76, 110\);\n {2}draw\(o0\);\n {2}player\.control\(\);/);
    assert.match(room, /set\.horizon\(36\);/);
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

  const UNCLOSED =
    "Cannot compile logic:9: Line 1: This { has no matching }. Add } after its last command.";
  for (const [source, room, hero] of [
    [
      "nonsense(v40, 3);\nreturn;\n",
      "LOGIC 9 has a mistake. Fix it, then try again.",
      "Cannot compile logic:9: Line 1: There is no action 'nonsense'. Check the spelling.",
    ],
    ["if (isset(f5)) {\n  assignn(32, 7);\n", UNCLOSED, UNCLOSED],
  ] as const)
    test(`a form waits while another LOGIC is unfinished, and names it: ${source.split("\n")[0]}`, () => {
      const game = starterGame();
      game.write({ "logic:9": source });
      const refusal = (form: GuidedOutcome) => (form.ok ? "accepted" : form.message);
      assert.equal(refusal(prepareGuidedAddRoom(game, { title: "Safe room" })), room);
      assert.equal(refusal(prepareGuidedPlaceEgo(game, { room: 1, x: 90 })), hero);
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

  test("an invalid or ambiguous alias refuses instead of guessing", () => {
    const game = starterGame();
    game.write({ "logic:9": "#define coins\nassignn(coins, 7);\nreturn;\n" });
    const bad = prepareGuidedAddRoom(game, { title: "Safe room" });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "custom-code");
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
        sound: "chime_sound",
        on: { type: "command", command: "wave" },
      }),
    );
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.deepEqual(bindings.cue_done, { kind: "flag", num: 33 }, "f32 stays with LOGIC 9");
  });

  test("refuses a missing hero view and an off-picture spawn", () => {
    const game = starterGame();
    const missing = prepareGuidedAddRoom(game, { egoView: 42 });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.code, "missing");
      assert.equal(missing.key, "view:42");
    }
    const offscreen = prepareGuidedAddRoom(game, { egoView: 0, spawn: { x: 158, y: 100 } });
    assert.equal(offscreen.ok, false);
    if (!offscreen.ok) assert.equal(offscreen.code, "invalid-input");
  });
});

describe("guided place hero", () => {
  test("rewrites only the position literals of the recognized entry block", () => {
    const game = starterGame();
    const before = game.text("logic:1");
    const op = mustPrepare(prepareGuidedPlaceEgo(game, { room: 1, x: 100, y: 130 }));
    const after = op.changes[0]!.content as string;
    assert.equal(
      after,
      before.replace("position(o0, 80, 140)", "position(o0, 100, 130)"),
      "exactly the position arguments change",
    );
    assert.deepEqual(op.affectedKeys, ["logic:1"]);
    const preview = op.showCode.find((p) => p.key === "logic:1")!;
    assert.equal(preview.lines.length, 1);
    assert.equal(preview.lines[0]!.start, roomLines(after, "position(o0, 100, 130)"));
    assert.match(preview.text, /position\(o0, 100, 130\);/);
  });

  test("rebinds the hero view through the room's own literal references", () => {
    const game = starterGame();
    const bindings = JSON.parse(game.text("bindings"));
    bindings.shadow_view = { kind: "view", num: 0 };
    game.write({ bindings: JSON.stringify(bindings) });
    const before = game.text("logic:1");
    const op = mustPrepare(prepareGuidedPlaceEgo(game, { room: 1, view: 0 }));
    const after = op.changes[0]!.content as string;
    assert.equal(
      after,
      before
        .replace("load.view(hero_view)", "load.view(0)")
        .replace("set.view(o0, hero_view)", "set.view(o0, 0)"),
      "only the view references change",
    );
  });

  test("refuses an entry block without a literal ego position", () => {
    const game = starterGame("boilerplate");
    const op = prepareGuidedPlaceEgo(game, { room: 1, x: 10, y: 100 });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "custom-code");
      assert.equal(op.key, "logic:1");
      assert.match(op.message, /position/);
    }
  });

  test("refuses a doubled or computed ego setup as custom code", () => {
    const game = starterGame();
    const doubled = game
      .text("logic:1")
      .replace("  position(o0, 80, 140);", "  position(o0, 80, 140);\n  position(o0, 10, 140);");
    game.write({ "logic:1": doubled });
    const op = prepareGuidedPlaceEgo(game, { room: 1, x: 5 });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "custom-code");
  });

  test("refuses an unparseable room without rewriting it", () => {
    const game = starterGame();
    game.write({ "logic:1": "if (isset(f5) {\n" });
    const op = prepareGuidedPlaceEgo(game, { room: 1, x: 5 });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "uncompilable");
  });

  test("refuses a position that cannot hold the hero below the horizon", () => {
    const game = starterGame();
    const op = prepareGuidedPlaceEgo(game, { room: 1, x: 80, y: 30 });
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

  test("refuses an existing command unless replacement is explicit", () => {
    const game = starterGame();
    const op = prepareGuidedRespondToCommand(game, {
      room: 1,
      command: "look",
      response: "Trees.",
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "conflict");
      assert.ok(op.lines, "the refusal names the existing handler's lines");
    }
  });

  test("replaceExisting rewrites only inline reply text and keeps other handlers", () => {
    const game = starterGame();
    const op = mustPrepare(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "look",
        response: "A quiet clearing.",
        replaceExisting: true,
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /if \(said\("look"\)\) \{ print\("A quiet clearing\."\); \}/);
    assert.match(room, /said\("listen"\)/);
    assert.equal(op.affectedKeys.includes("words"), false, "no reseeded vocabulary");
  });

  test("replaceExisting rewrites only the reply text and keeps its message number", () => {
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
        replaceExisting: true,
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
    game.add(prepareGuidedAddRoom(game, { logicId: 37, pictureId: 40 }));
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
    game.add(prepareGuidedAddRoom(game, { egoView: "hero_view" }));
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
        sound: "chime_sound",
        on: { type: "command", command: "wave" },
        completionMessage: "The tune fades.",
      }),
    );
    assert.deepEqual([...op.affectedKeys].sort(), ["bindings", "logic:1"]);
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    // The cue starts before the modal print window opens, matching the seeded convention.
    assert.match(
      room,
      /if \(said\("wave"\)\) \{\n {2}load\.sound\(chime_sound\);\n {2}sound\(chime_sound, cue_done\);\n {2}print\("You wave politely\."\);\n\}/,
    );
    assert.match(
      room,
      /if \(isset\(cue_done\)\) \{\n {2}print\("The tune fades\."\);\n {2}reset\(cue_done\);\n\}\n$/,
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
      sound: "chime_sound",
      on: { type: "command", command: "listen" },
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "conflict");
      assert.match(op.message, /already plays a sound/);
    }
  });

  test("refuses a missing sound, an unknown command and an ambiguous one", () => {
    const game = starterGame();
    const noSound = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 7,
      on: { type: "command", command: "listen" },
    });
    assert.equal(noSound.ok, false);
    if (!noSound.ok) {
      assert.equal(noSound.code, "missing");
      assert.equal(noSound.key, "sound:7");
    }
    const noCommand = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 1,
      on: { type: "command", command: "zzyzx" },
    });
    assert.equal(noCommand.ok, false);
    if (!noCommand.ok) assert.equal(noCommand.code, "missing");
    const noHandler = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 1,
      on: { type: "command", command: "key" },
    });
    // "key" may exist in the dictionary but no handler answers it.
    assert.equal(noHandler.ok, false);
    if (!noHandler.ok) assert.equal(noHandler.code, "missing");
  });

  test("binds a region rule and guards against retriggering", () => {
    const game = starterGame();
    const regionRoom = `// Room 3 — test room.
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  accept.input();
}
// @rule grove "The grove" region
if (!isset(f40) && posn(o0, 20, 100, 60, 130)) {
  set(f40);
  print("You found the grove.");
}
// @end
return;
`;
    game.write({ "logic:3": regionRoom });
    const op = mustPrepare(
      prepareGuidedPlaySound(game, {
        room: 3,
        sound: 1,
        on: { type: "region", rule: "grove" },
      }),
    );
    const room = op.changes.find((c) => c.key === "logic:3")!.content as string;
    assert.match(
      room,
      /\/\/ @end\nif \(isset\(f40\) && !isset\(cue_started\)\) \{\n {2}set\(cue_started\);\n {2}load\.sound\(1\);\n {2}sound\(1, cue_done\);\n\}/,
    );
    assert.match(room, /if \(isset\(cue_done\)\) \{\n {2}reset\(cue_done\);\n\}\nreturn;/);
    const bindings = JSON.parse(op.changes.find((c) => c.key === "bindings")!.content as string);
    assert.equal(bindings.cue_done.num, 32);
    assert.equal(bindings.cue_started.num, 33);
    assert.equal(bindings.cue_done.kind, "flag");
  });

  test("keeps an explicit existing completion flag when it is genuinely safe", () => {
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
        sound: "chime_sound",
        on: { type: "command", command: "wave" },
        flag: "chime_done",
      }),
    );
    // The seeded f204 binding is reused: no new reservation appears.
    assert.equal(
      op.changes.some((c) => c.key === "bindings"),
      false,
      "an existing flag needs no new reservation",
    );
    const room = op.changes.find((c) => c.key === "logic:1")!.content as string;
    assert.match(room, /sound\(chime_sound, chime_done\);/);
    assert.match(room, /if \(isset\(chime_done\)\) \{\n {2}reset\(chime_done\);\n\}/);
  });

  test("refuses a completion flag that is the region's own latch", () => {
    const game = starterGame();
    const regionRoom = `// Room 3 — test room.
if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  accept.input();
}
// @rule grove "The grove" region
if (!isset(f40) && posn(o0, 20, 100, 60, 130)) {
  set(f40);
}
// @end
return;
`;
    game.write({ "logic:3": regionRoom });
    bindNames(game, { grove_seen: { kind: "flag", num: 40 } });
    const op = prepareGuidedPlaySound(game, {
      room: 3,
      sound: 1,
      on: { type: "region", rule: "grove" },
      flag: "grove_seen",
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "conflict");
      assert.match(op.message, /latch/);
      assert.equal(op.key, "logic:3");
    }
    assert.equal(game.text("logic:3"), regionRoom, "the refusal changed nothing");
  });

  test("refuses interpreter-owned flags as cue state", () => {
    const game = starterGame();
    bindNames(game, { newroom_flag: { kind: "flag", num: 5 } });
    game.write({
      "logic:1": game.text("logic:1").replace("isset(new_room)", "isset(newroom_flag)"),
    });
    game.add(
      prepareGuidedRespondToCommand(game, {
        room: 1,
        command: "wave",
        response: "You wave politely.",
      }),
    );
    const op = prepareGuidedPlaySound(game, {
      room: 1,
      sound: 1,
      on: { type: "command", command: "wave" },
      flag: "newroom_flag",
    });
    assert.equal(op.ok, false);
    if (!op.ok) {
      assert.equal(op.code, "invalid-input");
      assert.match(op.message, /interpreter-owned/);
    }
  });

  test("refuses a region written in custom code without touching it", () => {
    const game = starterGame();
    const custom = `if (isset(f5)) {
  assignn(v50, 1);
  load.pic(v50);
  draw.pic(v50);
  show.pic();
  accept.input();
}
// @rule pond "The pond" region
if (!isset(f40) && posn(o0, 20, 100, 60, 130)) {
  set(f40);
  set(f41);
  print("Splash.");
}
// @end
return;
`;
    game.write({ "logic:3": custom });
    const op = prepareGuidedPlaySound(game, {
      room: 3,
      sound: 1,
      on: { type: "region", rule: "pond" },
    });
    assert.equal(op.ok, false);
    if (!op.ok) assert.equal(op.code, "custom-code");
  });
});

describe("guided operation surface", () => {
  test("freeform edits elsewhere survive a guided change byte for byte", () => {
    const game = starterGame();
    const boot = game.text("logic:0") + "\n// custom note\n";
    game.write({ "logic:0": boot });
    game.add(prepareGuidedPlaceEgo(game, { room: 1, x: 90 }));
    assert.match(game.text("logic:1"), /position\(o0, 90, 140\)/);
    assert.equal(game.text("logic:0"), boot, "unrelated custom source is preserved");
  });

  test("exposes the reviewable contract the caller renders", () => {
    const game = starterGame();
    const op = mustPrepare(prepareGuidedPlaceEgo(game, { room: 1, x: 90 }));
    const kind: GuidedOperationKind = op.kind;
    assert.equal(kind, "place-ego");
    const changes: readonly GuidedChange[] = op.changes;
    const previews: readonly GuidedSourcePreview[] = op.showCode;
    const ranges: readonly GuidedLineRange[] = previews.flatMap((p) => p.lines);
    assert.ok(changes.length > 0 && ranges.length > 0);
    assert.ok(ranges.every((r) => r.start >= 1 && r.end >= r.start));

    const refusal = prepareGuidedPlaceEgo(game, { room: 9, x: 90 });
    assert.equal(refusal.ok, false);
    if (!refusal.ok) {
      const failure: GuidedRefusal = refusal;
      const code: GuidedFailureCode = failure.code;
      assert.equal(code, "missing");
    }

    const on: GuidedCueTarget = { type: "command", command: "wave" };
    assert.equal(on.type, "command");
  });
});

test("a call with a name that every object has is an ordinary mistake", () => {
  for (const name of ["constructor", "toString", "__proto__"])
    for (const call of [`${name}(v40);`, `if (${name}(f40)) { return; }`]) {
      const game = starterGame();
      game.write({ "logic:3": `${call}\nreturn;` });
      const result = prepareGuidedPlaySound(game, {
        room: 1,
        sound: "chime_sound",
        on: { type: "command", command: "wave" },
        createCommand: true,
      });
      assert.match(
        result.ok ? "accepted" : result.message,
        new RegExp(`^Cannot compile logic:3: Line 1: There is no .*'${name}'`),
      );
    }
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
