/**
 * The source files download holds the playable game and its text: what another tool or a git
 * reader opens compiles to the game's own bytes, and nothing private travels with it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTutorial } from "../../games/adventure-department/game.ts";
import type { AuthoringState } from "../../src/authoring/authoringState.ts";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { compileProjectLogic } from "../../src/authoring/projectLogic.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createStarterProject } from "../../src/authoring/starterProject.ts";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok, parseWordsTok } from "../../src/logic/words.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { buildPublicGameZip } from "../src/archive/projectArchive.ts";
import { buildSourceZip } from "../src/archive/sourceArchive.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { testProjectId } from "./identity.ts";

const profile = PROFILES["2.936"]!;

function stored(game: Partial<CachedGameData> & Pick<CachedGameData, "files">): CachedGameData {
  return {
    projectId: testProjectId("source-files"),
    title: "Source files",
    authoredAt: "2026-01-01T00:00:00.000Z",
    words: [],
    ...game,
  };
}

/** Every text file in the ZIP, by its lowercase path. */
async function unpack(zip: Uint8Array): Promise<Map<string, string>> {
  const entries = await readZipEntries(zip);
  return new Map(
    [...entries]
      .filter(([name]) => name.endsWith(".TXT"))
      .map(([name, bytes]) => [name.toLowerCase(), new TextDecoder().decode(bytes)]),
  );
}

/**
 * Compile a file as AGI Studio and WinAGI document it: the #include line is replaced by the
 * contents of the file it names, and nothing outside the folder is consulted.
 */
function compile(
  text: string,
  src: Map<string, string>,
  files: Record<string, Uint8Array>,
  repeatTests: boolean,
) {
  const whole = text.replace(/^#include "([^"]+)"$/gm, (_, name: string) => {
    const included = src.get(`src/${name}`);
    assert.ok(included, `${name} is in the ZIP`);
    return included;
  });
  const dictionary = new Map(parseWordsTok(files["WORDS.TOK"]!).map(({ word, id }) => [word, id]));
  return assembleLogic(whole, { profile, dictionary, repeatTests }).payload;
}

/** `repeatTests` compiles as releases before 1.3.5 did, for a game they made. */
async function assertCompiles(
  data: CachedGameData,
  { repeatTests = false } = {},
): Promise<Map<string, string>> {
  const { zip, notes } = buildSourceZip(data);
  assert.deepEqual(notes, []);
  const src = await unpack(zip);
  const game = openContainer(new Map(Object.entries(data.files)), { profile });
  let checked = 0;
  for (let num = 0; num < 256; num++) {
    const payload = game.getResource("logic", num);
    const text = src.get(`src/logic${num}.txt`);
    assert.equal(text === undefined, payload === null, `LOGIC ${num} has one text file`);
    if (!payload || text === undefined) continue;
    assert.deepEqual(
      compile(text, src, data.files, repeatTests),
      payload,
      `LOGIC ${num} keeps its bytes`,
    );
    checked++;
  }
  assert.ok(checked > 0);
  // Opening the ZIP here gives the same game the Playable game download gives.
  const opened = await readGameZip(zip);
  assert.deepEqual(opened, await readGameZip(buildPublicGameZip(data)));
  assert.equal(opened.project, undefined);
  return src;
}

for (const kind of ["starter", "boilerplate"] as const)
  test(`every LOGIC of a new ${kind} project compiles to the game's bytes`, async () => {
    const starter = createStarterProject(kind);
    const src = await assertCompiles(
      stored({
        files: Object.fromEntries(starter.files()),
        workspace: writeProjectWorkspace({
          ...Object.fromEntries(
            [...starter.sources.logics].map(([num, source]) => [`logic:${num}`, source]),
          ),
          bindings: JSON.stringify(starter.bindings),
        }),
      }),
    );
    for (const [num, source] of starter.sources.logics)
      assert.ok(
        src.get(`src/logic${num}.txt`)!.endsWith(source),
        `LOGIC ${num} keeps its comments and names`,
      );
    assert.match(src.get("src/globals.txt")!, /^#define dead f202 \/\/ Flag 202$/m);
    assert.match(src.get("src/globals.txt")!, /^#define new_room f5 \/\/ Flag 5$/m);
    assert.match(src.get("src/globals.txt")!, /^#define first_pic 1 \/\/ PICTURE 1$/m);
  });

// The tutorial keeps the bytes it was released with; an outside compiler gives the repaired rules.
test("every LOGIC of the bundled tutorial keeps its text", async () => {
  const tutorial = buildTutorial();
  const src = await assertCompiles(
    stored({
      files: tutorial.files,
      words: tutorial.words,
      authoringState: tutorial.project!.authoringState,
    }),
    { repeatTests: true },
  );
  assert.match(src.get("src/logic0.txt")!, /#define C_MENU 200/);
});

test("a LOGIC of an earlier release that is too full for today's compiler keeps its text", async () => {
  const source = `${"if (have.key() || (isset(f1) && isset(f2))) { v3 = 4; }\n".repeat(3300)}${"v4 = 5;\n".repeat(1000)}`;
  const dictionary = new Map<string, number>();
  assert.throws(() => assembleLogic(source, { profile, dictionary }), /length limit/);
  const container = createContainer();
  container.putFile("WORDS.TOK", buildWordsTok([]));
  container.putResource(
    "logic",
    0,
    assembleLogic(source, { profile, dictionary, repeatTests: true }).payload,
  );
  const src = await assertCompiles(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({ "logic:0": source, bindings: "{}" }),
    }),
    { repeatTests: true },
  );
  assert.ok(src.get("src/logic0.txt")!.endsWith(source));
});

const ROOMS = 250;
function largeProject(): CachedGameData {
  const words = Array.from({ length: 400 }, (_, i) => ({ word: `word${letters(i)}`, id: 300 + i }));
  const dictionary = new Map(words.map(({ word, id }) => [word, id]));
  const bindings: AuthoringState["bindings"] = {};
  for (let i = 0; i < 150; i++) {
    bindings[`flag_${i}`] = { kind: "flag", num: 30 + i };
    bindings[`count_${i}`] = { kind: "variable", num: 30 + i };
  }
  const container = createContainer();
  container.putFile("WORDS.TOK", buildWordsTok(words));
  container.putFile("OBJECT", buildObjectFile([{ name: "?" }, { name: "key", startingRoom: 5 }]));
  const documents: Record<string, string> = { bindings: JSON.stringify(bindings) };
  for (let num = 0; num < ROOMS; num++) {
    const near = num % 150;
    const source = [
      `// Room ${num} counts a visit once.`,
      `if (new_room && !flag_${near}) { set(flag_${near}); count_${near} = count_${149 - near}; }`,
      `if (said("word${letters(num)}") || count_${near} == 3) {`,
      ...Array.from({ length: 12 }, (_, i) => `  print("Room ${num} says ${i}.");`),
      `  goto done;`,
      `} else { score = current_room; }`,
      `done:`,
      ``,
    ].join("\n");
    container.putResource(
      "logic",
      num,
      compileProjectLogic(source, { profile, dictionary, bindings }).assembly.payload,
    );
    // Every fifth LOGIC was never edited here, so only its bytes exist.
    if (num % 5) documents[`logic:${num}`] = source;
  }
  return stored({
    files: Object.fromEntries(container.files),
    workspace: writeProjectWorkspace(documents),
  });
}
function letters(num: number): string {
  return String.fromCharCode(97 + Math.floor(num / 26), 97 + (num % 26));
}

test("every LOGIC of a large project compiles to the game's bytes, edited or not", async () => {
  const src = await assertCompiles(largeProject());
  assert.equal([...src.keys()].filter((name) => name.startsWith("src/logic")).length, ROOMS);
  assert.match(src.get("src/logic6.txt")!, /^#include "globals\.txt"\n\n\/\/ Room 6 counts/);
  assert.match(src.get("src/logic5.txt")!, /^\/\/ Decompiled from the game files\.\n/);
});

test("words, objects and room names are plain lists", async () => {
  const container = createContainer();
  const logic = assembleLogic("return;", { profile, dictionary: new Map() }).payload;
  for (const num of [0, 1, 2]) container.putResource("logic", num, logic);
  container.putFile(
    "WORDS.TOK",
    buildWordsTok([
      { word: "look", id: 2 },
      { word: "examine", id: 2 },
      { word: "the", id: 0 },
    ]),
  );
  container.putFile("OBJECT", buildObjectFile([{ name: "?" }, { name: "key", startingRoom: 5 }]));
  const room = (title: string) => ({ title, description: "Private plan", exits: {} });
  const { zip } = buildSourceZip(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({
        world: JSON.stringify({
          rooms: {
            1: room("The clearing"),
            2: { ...room("Room 2"), titleIsDefault: true },
            3: room("A secret still to build"),
          },
          facts: {},
          quests: {},
        }),
      }),
    }),
  );
  const src = await unpack(zip);
  assert.equal(src.get("src/words.txt"), "0: the\n2: examine, look\n");
  assert.equal(src.get("src/objects.txt"), "0: ? (room 0)\n1: key (room 5)\n");
  assert.equal(src.get("src/rooms.txt"), "1: The clearing\n");
});

test("the names of rooms and resources nobody has built stay out", async () => {
  const bindings: AuthoringState["bindings"] = {
    secret_lab: { kind: "logic", num: 9 },
    secret_lab_pic: { kind: "picture", num: 9 },
    secret_lab_note: { kind: "message", num: 1, logic: 9 },
    clearing: { kind: "logic", num: 1 },
    greeting: { kind: "message", num: 1, logic: 1 },
    clearing_pic: { kind: "picture", num: 1 },
    lamp_lit: { kind: "flag", num: 60 },
    // The game already leads here, so its LOGIC needs the name to compile.
    next_room: { kind: "logic", num: 3 },
  };
  const source = "if (new_room) { new.room(next_room); }\n";
  const container = createContainer();
  container.putResource("picture", 1, new Uint8Array([0xff]));
  container.putFile("WORDS.TOK", buildWordsTok([]));
  for (const num of [0, 1])
    container.putResource(
      "logic",
      num,
      compileProjectLogic(source, { profile, dictionary: new Map(), bindings }).assembly.payload,
    );
  const src = await assertCompiles(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({
        bindings: JSON.stringify(bindings),
        "logic:0": source,
        "logic:1": source,
      }),
    }),
  );
  assert.deepEqual(
    [...src.get("src/globals.txt")!.matchAll(/^#define (\w+)/gm)].map((match) => match[1]).sort(),
    ["clearing", "clearing_pic", "greeting", "lamp_lit", "new_room", "next_room"],
  );
  assert.doesNotMatch([...src.values()].join("\n"), /secret/);
});

test("a LOGIC in a game without names includes no other file", async () => {
  const container = createContainer();
  const source = "// Nothing here yet.\nreturn;\n";
  container.putFile("WORDS.TOK", buildWordsTok([]));
  container.putResource(
    "logic",
    0,
    assembleLogic(source, { profile, dictionary: new Map() }).payload,
  );
  const src = await assertCompiles(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({ "logic:0": source }),
    }),
  );
  assert.deepEqual([...src], [["src/logic0.txt", source]]);
});

test("a LOGIC saved when names were bare numbers keeps its text and its bytes", async () => {
  const bindings: AuthoringState["bindings"] = { counter: { kind: "variable", num: 40 } };
  // 1.2 read the name as the number 40; today the same line copies variable 40.
  const source = "// Old habit.\nv50 = counter;\n";
  const container = createContainer();
  container.putFile("WORDS.TOK", buildWordsTok([]));
  container.putResource(
    "logic",
    0,
    assembleLogic(`#define counter 40\n${source}`, { profile, dictionary: new Map() }).payload,
  );
  const src = await assertCompiles(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({
        bindings: JSON.stringify(bindings),
        "logic:0": source,
      }),
    }),
  );
  assert.equal(src.get("src/logic0.txt"), `#define counter 40\n\n${source}`);
});

test("a LOGIC that defines a shared name itself brings its own list, so it still compiles", async () => {
  const bindings: AuthoringState["bindings"] = {
    lamp: { kind: "flag", num: 60 },
    door: { kind: "flag", num: 61 },
  };
  const sources = [
    // Its own `lamp` is the number 7; `score` is a built-in name LOGIC 1 uses.
    "// Brought along.\n#define lamp 7\n#define score 9\nv50 = lamp;\nv51 = score;\nset(door);\n",
    "// Uses the shared names.\nset(lamp);\nv50 = score;\n",
    "// Defines them all.\n#define lamp 7\n#define door 8\n#define score 9\nv50 = lamp;\n",
  ];
  const container = createContainer();
  container.putFile("WORDS.TOK", buildWordsTok([]));
  for (const [num, source] of sources.entries())
    container.putResource(
      "logic",
      num,
      compileProjectLogic(source, { profile, dictionary: new Map(), bindings }).assembly.payload,
    );
  const src = await assertCompiles(
    stored({
      files: Object.fromEntries(container.files),
      workspace: writeProjectWorkspace({
        bindings: JSON.stringify(bindings),
        "logic:0": sources[0]!,
        "logic:1": sources[1]!,
        "logic:2": sources[2]!,
      }),
    }),
  );
  assert.equal(src.get("src/logic0.txt"), `#define door f61\n\n${sources[0]}`);
  assert.equal(src.get("src/logic1.txt"), `#include "globals.txt"\n\n${sources[1]}`);
  assert.equal(src.get("src/logic2.txt"), sources[2]);
});

test("a LOGIC that cannot be read gets no text, and the download says which", async () => {
  const starter = createStarterProject("starter");
  const files = Object.fromEntries(starter.files());
  // LOGIC 7 is listed at an address past the end of its volume.
  files["LOGDIR"]!.set([0x0f, 0xff, 0xf0], 7 * 3);
  const { zip, notes } = buildSourceZip(stored({ files }));
  const src = await unpack(zip);
  assert.equal(src.has("src/logic7.txt"), false);
  assert.ok(src.has("src/logic1.txt"));
  assert.deepEqual(notes, [
    "No text could be made for LOGIC 7. The game files in the ZIP are unchanged.",
  ]);
  for (let num = 7; num < 20; num++) files["LOGDIR"]!.set([0x0f, 0xff, 0xf0], num * 3);
  assert.deepEqual(buildSourceZip(stored({ files })).notes, [
    "No text could be made for LOGIC 7, LOGIC 8, LOGIC 9, LOGIC 10, LOGIC 11 and 8 more. The game files in the ZIP are unchanged.",
  ]);
});

test("nothing private travels with the source files", async () => {
  const starter = createStarterProject("starter");
  const secret = (what: string): string => `SECRET-${what}`;
  const image = new TextEncoder().encode(secret("image"));
  const data = stored({
    files: {
      ...Object.fromEntries(starter.files()),
      "TESTS.JSON": new TextEncoder().encode(secret("stored-tests")),
    },
    provider: secret("provider"),
    model: secret("model"),
    sessionId: secret("session"),
    transcript: [{ role: "user", content: secret("transcript") }],
    conversationHistory: [
      { provider: "stub", model: "stub", transcript: [secret("older-conversation")] },
    ],
    chats: { note: secret("chats") } as unknown as CachedGameData["chats"],
    projectHistory: { note: secret("history") } as unknown as CachedGameData["projectHistory"],
    recoveryDraft: { note: secret("draft") } as unknown as CachedGameData["recoveryDraft"],
    references: [{ name: secret("reference"), data: image }] as unknown as NonNullable<
      CachedGameData["references"]
    >,
    workspace: writeProjectWorkspace({
      "logic:1": starter.sources.logics.get(1)!,
      // A claim the game does not hold is an edit that never reached it.
      "logic:0": `// ${secret("unsaved-edit")}\nreturn;`,
      bindings: JSON.stringify(starter.bindings),
      notes: secret("notes"),
      tests: JSON.stringify([secret("tests")]),
      world: JSON.stringify({
        rooms: { 1: { title: "The clearing", description: secret("room-plan"), exits: {} } },
        facts: { plot: secret("fact") },
        quests: { main: { description: secret("quest"), requires: [] } },
      }),
    }),
  });
  assert.match(JSON.stringify(data), /SECRET-/);
  const { zip } = buildSourceZip(data);
  assert.doesNotMatch(new TextDecoder("latin1").decode(zip), /SECRET-/);
  assert.deepEqual(
    [...(await readZipEntries(zip)).keys()].filter((name) => !name.startsWith("SRC/LOGIC")).sort(),
    [
      ...starter.files().keys(),
      "GAME.JSON",
      "SRC/GLOBALS.TXT",
      "SRC/ROOMS.TXT",
      "SRC/WORDS.TXT",
    ].sort(),
  );
});
