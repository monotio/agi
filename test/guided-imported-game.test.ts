import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE_TEMPLATE_DEATH_TRACKS } from "../src/authoring/baseTemplate.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../src/authoring/projectDocuments.ts";
import { ProjectDraft } from "../src/authoring/projectDraft.ts";
import { projectLogicReader } from "../src/authoring/projectLogicText.ts";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import {
  prepareGuidedConnectDoor,
  prepareGuidedItem,
  prepareGuidedPlaceEgo,
  prepareGuidedPlaySound,
  prepareGuidedRespondToCommand,
  type GuidedContext,
  type GuidedOutcome,
} from "../src/authoring/guidedProject.ts";
import { createContainer } from "../src/container/container.ts";
import { buildLogicResource, parseLogicResource } from "../src/logic/resource.ts";
import { PROFILES } from "../src/runtime/profile.ts";

/**
 * A game opened from its AGI files keeps every LOGIC as bytes until somebody edits it. The forms
 * add their lines to the text the editor shows for it, as if the person had typed them there.
 */
const profile = PROFILES["2.936"];
const room = (view: number, more = "") => `
if (isset(f5)) {
  assignn(v30, 1);
  load.pic(v30);
  draw.pic(v30);
  load.view(${view});
  animate.obj(o0);
  set.view(o0, ${view});
  position(o0, 40, 120);
  draw(o0);
  show.pic();
  accept.input();
}
${more}
return;
`;
const ANSWERS = `
#message 1 "It is dark."
if (said("look", "lamp")) { print(m1); }
if (said("look", "sky")) { print(m1); }
if (said("look", "door")) { print("A red door."); }
if (said("get", "coin")) { get(1); }
`;

/** The game as an import opens it: no text, only bytes. */
function imported(
  logics: Record<string, string> = {},
): GuidedContext & { documents: Record<string, string | Uint8Array> } {
  const cel = { width: 4, height: 8, transparentColor: 15, pixels: Array(32).fill(1) };
  const files = Object.fromEntries(
    compileProjectDocuments({
      files: Object.fromEntries(createContainer().files),
      profileId: profile.id,
      documents: {
        "logic:0": "if (isset(f5)) { set(f30); } call.v(v0);",
        "logic:1": room(1, ANSWERS),
        "logic:2": room(1),
        ...logics,
        "picture:1": "vis 1\nfill 0,0\nend",
        "view:1": JSON.stringify({ loops: [{ cels: [cel] }] }),
        "sound:1": JSON.stringify(BASE_TEMPLATE_DEATH_TRACKS),
        words: JSON.stringify([
          ["look", 100],
          ["lamp", 101],
          ["sky", 102],
          ["door", 103],
          ["get", 104],
          ["coin", 105],
          ["open", 106],
          ["climb", 107],
        ]),
        inventory: JSON.stringify([
          { name: "nothing", startingRoom: 0 },
          { name: "coin", startingRoom: 1 },
        ]),
      },
    }).files(),
  );
  const { documents, diagnostics } = readProjectDocuments({ files, profileId: profile.id });
  assert.deepEqual(diagnostics, []);
  return { draft: new ProjectDraft(documents), files, profileId: profile.id, documents };
}

const FORMS: Record<string, (ctx: GuidedContext) => GuidedOutcome> = {
  "Answer a sentence": (ctx) =>
    prepareGuidedRespondToCommand(ctx, { room: 1, command: "open window", response: "Stuck." }),
  Door: (ctx) =>
    prepareGuidedConnectDoor(ctx, {
      room: 1,
      destination: 2,
      box: { x1: 100, y1: 100, x2: 120, y2: 120 },
    }),
  "Thing to pick up": (ctx) =>
    prepareGuidedItem(ctx, { room: 1, name: "key", view: 1, x: 80, y: 120, response: "Yours." }),
  "Sound when…": (ctx) =>
    prepareGuidedPlaySound(ctx, {
      room: 1,
      sound: 1,
      on: { type: "command", command: "ring bell" },
      createCommand: true,
    }),
};

for (const [form, prepare] of Object.entries(FORMS))
  test(`${form} adds only its own lines to an untouched LOGIC of an imported game`, () => {
    const ctx = imported();
    const original = ctx.documents["logic:1"] as Uint8Array;
    const reader = projectLogicReader(ctx.documents, profile);
    const prepared = prepare(ctx);
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
    assert.deepEqual(
      prepared.changes.filter(({ key }) => key.startsWith("logic:")).map(({ key }) => key),
      ["logic:1"],
      "every other LOGIC keeps its bytes",
    );
    // The lines that the form shows, taken out again, leave the text of the editor.
    const lines = (prepared.changes.find(({ key }) => key === "logic:1")!.content as string).split(
      "\n",
    );
    for (const { start, end } of [...prepared.showCode[0]!.lines].sort((a, b) => b.start - a.start))
      lines.splice(start - 1, end - start + 1);
    assert.equal(lines.join("\n"), reader.text("logic:1"));
    assert.deepEqual(
      compileProjectLogic(lines.join("\n"), {
        profile,
        dictionary: reader.dictionary(),
        bindings: {},
      }).assembly.payload,
      original,
    );
    const done = prepared.apply();
    ctx.draft.undo(done.id);
    assert.deepEqual(ctx.draft.capture().read("logic:1")!.content, original, "Undo brings it back");
  });

test("Place hero moves the hero of an untouched room, and a door reaches one", () => {
  const ctx = imported();
  const moved = prepareGuidedPlaceEgo(ctx, { room: 1, x: 90, y: 130 });
  assert.ok(moved.ok, moved.ok ? "" : moved.message);
  assert.match(moved.changes[0]!.content as string, /\n {2}position\(o0, 90, 130\);\n/);
  const door = prepareGuidedConnectDoor(ctx, {
    room: 1,
    destination: 2,
    box: { x1: 100, y1: 100, x2: 120, y2: 120 },
    arrival: { x: 20, y: 140 },
  });
  assert.ok(door.ok, door.ok ? "" : door.message);
  const behind = door.changes.find(({ key }) => key === "logic:2")!.content as string;
  assert.match(behind, /if \(equaln\(prev_room, 1\)\) \{\n {4}position\(o0, 20, 140\);/);
});

test("a new answer leaves other lines that show the same message alone", () => {
  const answer = (command: string) => {
    const prepared = prepareGuidedRespondToCommand(imported(), {
      room: 1,
      command,
      response: "Bright.",
      replaceExisting: true,
    });
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
    return prepared.changes[0]!.content as string;
  };
  const lamp = answer("look lamp");
  assert.match(lamp, /#message 1 "It is dark\."/);
  assert.match(lamp, /said\("look", "lamp"\)\) \{\n {2}print\("Bright\."\);/);
  assert.match(lamp, /said\("look", "sky"\)\) \{\n {2}print\(m1\);/);
  assert.match(answer("look door"), /#message 2 "Bright\."/);
});

for (const [way, line] of Object.entries({
  "print.v": "print.v(v72);",
  "print.at.v": "print.at.v(v72, 5, 5, 20);",
  "display.v": "display.v(v73, v73, v72);",
  "%m": 'print("The note says: %m1");',
}))
  test(`a new answer leaves a message alone that the room also shows with ${way}`, () => {
    const more = `
#message 1 "It is dark."
if (said("look", "lamp")) { print(m1); }
if (said("look", "door")) { assignn(v72, 1); assignn(v73, 5); ${line} }
`;
    const prepared = prepareGuidedRespondToCommand(imported({ "logic:1": room(1, more) }), {
      room: 1,
      command: "look lamp",
      response: "Bright.",
      replaceExisting: true,
    });
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
    const text = prepared.changes[0]!.content as string;
    assert.match(text, /#message 1 "It is dark\."/);
    assert.match(text, /said\("look", "lamp"\)\) \{\n {2}print\("Bright\."\);/);
  });

test("an object that an untouched room handles by its number is not drawn a second time", () => {
  const refused = prepareGuidedItem(imported(), {
    room: 1,
    name: "coin",
    view: 1,
    x: 80,
    y: 120,
    response: "Yours.",
  });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.message, "OBJECTS already has a coin. Choose another name.");
});

test("a LOGIC whose text does not give its bytes back is left alone, in plain words", () => {
  const ctx = imported();
  const { code, messages } = parseLogicResource(ctx.documents["logic:1"] as Uint8Array);
  // 0xfa is no command of this interpreter.
  const damaged = buildLogicResource(Uint8Array.of(...code, 0xfa, 0), messages);
  const draft = new ProjectDraft({ ...ctx.documents, "logic:1": damaged });
  const refused = FORMS["Answer a sentence"]!({ ...ctx, draft });
  assert.equal(
    !refused.ok && refused.message,
    "Studio cannot read all of LOGIC 1, so it cannot add lines there. Choose another room.",
  );
});

test("a sentence with a small word is answered with and without it", () => {
  const prepared = prepareGuidedRespondToCommand(imported(), {
    room: 1,
    command: "look at the moon",
    response: "It is full.",
  });
  assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
  const words = new Map(
    JSON.parse(prepared.changes.find(({ key }) => key === "words")!.content as string) as [
      string,
      number,
    ][],
  );
  assert.equal(words.get("at"), 0);
  assert.equal(words.get("the"), 0);
  assert.match(prepared.changes[0]!.content as string, /said\("look", "moon"\)/);
});

test("Sound when… takes the highest flag that no LOGIC names in a game that sets flags by number", () => {
  const boot = "if (isset(f5)) { set(f255); v40 = 60; set.v(v40); } call.v(v0);";
  const prepared = FORMS["Sound when…"]!(imported({ "logic:0": boot }));
  assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
  const names = JSON.parse(
    prepared.changes.find(({ key }) => key === "bindings")!.content as string,
  ) as Record<string, { kind: string; num: number }>;
  assert.deepEqual(
    Object.values(names).filter(({ kind }) => kind === "flag"),
    [{ kind: "flag", num: 254 }],
  );
  // Nothing is taken from a game that names every flag.
  const every = Array.from({ length: 224 }, (_, index) => `set(f${index + 32});`).join(" ");
  const full = FORMS["Sound when…"]!(imported({ "logic:0": `${every} ${boot}` }));
  assert.equal(
    !full.ok && full.message,
    "This game uses all its flags. Take one out of a LOGIC, then try again.",
  );
});

test("the answer form names the line inside another if that can already answer, and still adds", () => {
  const nested = `if (isset(f40)) {
  if (said("open", "door")) { print("Locked."); }
  else { if (said("climb", "...")) { print("Too high."); } }
}
if (said("look", "lamp")) { print("Bright."); }`;
  const answer = (command: string) => {
    const prepared = prepareGuidedRespondToCommand(imported({ "logic:1": room(1, nested) }), {
      room: 1,
      command,
      response: "It creaks.",
      replaceExisting: true,
    });
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.message);
    assert.match(prepared.changes[0]!.content as string, /print\("It creaks\."\)|"It creaks\."/);
    return prepared.note;
  };
  // Lines of the text that the editor shows: three messages, a gap, then the room.
  assert.equal(answer("open the door"), "Line 18 can already answer “open door”.");
  assert.equal(answer("climb door"), "Line 21 can already answer “climb door”.");
  assert.equal(answer("open lamp"), undefined);
  assert.equal(answer("look lamp"), undefined, "an answer of the room itself is replaced");
});
