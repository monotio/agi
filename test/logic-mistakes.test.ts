import assert from "node:assert/strict";
import { test } from "node:test";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic, AssemblerError } from "../src/logic/assembler.ts";
import { createLogicLspServer } from "../src/logic/lspServer.ts";
import type { LspOperations } from "../src/logic/lspTypes.ts";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { createProjectLogicLanguageSnapshot } from "../src/authoring/projectLanguage.ts";
import { executeAgentTool } from "../src/agent/tools.ts";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import { Engine } from "../src/runtime/engine.ts";
import { PROFILES } from "../src/runtime/profile.ts";

/**
 * A mistake names its line and the next step, in the same words for the
 * editor, a language client and the agent. Expected text is written by hand.
 */
const words = [
  ["look", 100],
  ["open", 101],
  ["door", 102],
] as const;
const profile = PROFILES["2.936"];
const dictionary = new Map(words);
const uri = "agi-project:///logic.1.lgc";

function editor(source: string) {
  return createProjectLogicLanguageSnapshot({ source, profile, dictionary, bindings: {} });
}
function apply(source: string, edit: { start: number; end: number; text: string }) {
  return source.slice(0, edit.start) + edit.text + source.slice(edit.end);
}

/** Source, the marked text, the message, and the source after its quick fix. */
const MISTAKES: readonly (readonly [string, string, string, string?])[] = [
  [
    'set(f30)\nprint("Hi.");',
    ")",
    "Line 1: Add ; at the end of this line.",
    'set(f30);\nprint("Hi.");',
  ],
  ["set(f30) reset(f31);", "reset", "Line 1: Add ; before reset.", "set(f30); reset(f31);"],
  ['print("Hi.";', ";", "Line 1: Add ) before the ;.", 'print("Hi.");'],
  ['print "Hi.");', '"Hi."', "Line 1: Add ( after print.", 'print( "Hi.");'],
  ["sound(5 f30);", "f30", "Line 1: Add , before f30.", "sound(5, f30);"],
  ["set(f30));", ")", "Line 1: This ) has no matching (. Remove it.", "set(f30);"],
  ["if (isset(f30))\n  set(f31);", ")", "Line 1: Put the commands for this if between { and }."],
  [
    "if (isset(f30)) {\n  set(f31);",
    "{",
    "Line 1: This { has no matching }. Add } after its last command.",
  ],
  [
    "if (isset(f30)) {\n  set(f31);\n}\n}",
    "}",
    "Line 4: This } has no matching {. Remove it.",
    "if (isset(f30)) {\n  set(f31);\n}\n",
  ],
  [
    "new_room(2);",
    "new_room",
    "Line 1: There is no action 'new_room'. Did you mean new.room?",
    "new.room(2);",
  ],
  [
    'Print("Hi.");',
    "Print",
    "Line 1: There is no action 'Print'. Did you mean print?",
    'print("Hi.");',
  ],
  ["isset(f30);", "isset", "Line 1: The condition 'isset' belongs inside if ( )."],
  [
    "if (set(f30)) { return; }",
    "set",
    "Line 1: The action 'set' belongs on its own line, outside if ( ).",
  ],
  [
    "sound(5);",
    "sound",
    "Line 1: The action 'sound' needs 2 values, and this has 1: sound(resource, flag).",
  ],
  ['get("key");', '"key"', "Line 1: Write an object here, such as i1."],
  ["get(key);", "key", "Line 1: Nothing is named key. Write the number of the object, such as i0."],
  [
    "if (has(key)) { return; }",
    "key",
    "Line 1: Nothing is named key. Write the number of the object, such as i0.",
  ],
  [
    "#define brass_key i3\nget(bras_key);",
    "bras_key",
    "Line 2: Nothing is named bras_key. Did you mean brass_key?",
    "#define brass_key i3\nget(brass_key);",
  ],
  [
    "print(Hello there);",
    "Hello",
    'Line 1: Nothing is named Hello. Put text in quotes: "Hello there".',
    'print("Hello there");',
  ],
  [
    "if (said(open)) { return; }",
    "open",
    'Line 1: Nothing is named open. Put words in quotes: "open".',
    'if (said("open")) { return; }',
  ],
  [
    'if (said("open", "dor")) { return; }',
    '"dor"',
    "Line 1: The word 'dor' is not in the dictionary. Add it to WORDS, or use door.",
  ],
  [
    "#define lamp_lit f40\nset(lamp_lt);",
    "lamp_lt",
    "Line 2: No flag is named lamp_lt. Did you mean lamp_lit?",
    "#define lamp_lit f40\nset(lamp_lit);",
  ],
  ['print("Hi.);\nreturn;', '"Hi.);', 'Line 1: Add " where this text ends.'],
  ["print(“Hi.”);", "“Hi.”", 'Line 1: Put text in straight double quotes: "Hi.".', 'print("Hi.");'],
  [
    "if (v30 = 5) { return; }",
    "=",
    "Line 1: Use == to compare. One = changes a variable.",
    "if (v30 == 5) { return; }",
  ],
  [
    "if (v30) { return; }",
    "v30",
    "Line 1: v30 is a variable. Compare it with a number, such as v30 > 0.",
  ],
  ["if (o1) { return; }", "o1", "Line 1: Write a condition here, such as isset(f30) or v30 == 5."],
  [
    "#define lamp_lit 40\nif (lamp_lit) { return; }",
    "lamp_lit",
    "Line 2: Write isset(lamp_lit) to test a flag.",
    "#define lamp_lit 40\nif (isset(lamp_lit)) { return; }",
  ],
  ['get("key", 2);', "get", "Line 1: The action 'get' needs 1 value, and this has 2: get(object)."],
  [
    "position(1);",
    "position",
    "Line 1: The action 'position' needs 3 values, and this has 1: position(actor, number, number).",
  ],
  [
    '#define hero "Bob"\nprint(hero);',
    '"Bob"',
    "Line 1: #define gives a name to a number. Write this text inside the command that uses it.",
  ],
  ["set(f30);;", ";", "Line 1: This ; is extra. Remove it.", "set(f30);"],
  [
    "if (f30) {\n  return;\n};",
    ";",
    "Line 3: This ; is extra. Remove it.",
    "if (f30) {\n  return;\n}",
  ],
  ["f30 = 1;", "f30", "Line 1: f30 is a flag. Use set(f30) or reset(f30)."],
  ["v30 = 300;", "300", "Line 1: This number is too high. Use 0 to 255."],
  ["goto start;", "goto", "Line 1: No label is named start. Add start: where the jump lands."],
  [
    "while (isset(f30)) {\n  set(f31);\n}",
    "while",
    "Line 1: LOGIC has no while. It runs again every cycle, so use if.",
  ],
  [
    "#define ego look\ndraw(ego);",
    "look",
    "Line 1: #define gives a name to a number, a variable such as v30 or a flag such as f30.",
  ],
];

for (const [source, marked, message, repaired] of MISTAKES)
  test(`${JSON.stringify(source)} reads: ${message}`, () => {
    assert.throws(
      () => assembleLogic(source, { profile, dictionary }),
      (error) => error instanceof AssemblerError && error.message === message,
    );
    const { diagnostics, quickFixes } = editor(source);
    assert.deepEqual(
      diagnostics.map((entry) => entry.message),
      [message],
      "one mistake gives one message",
    );
    assert.equal(source.slice(diagnostics[0]!.start, diagnostics[0]!.end), marked);
    const server = createLogicLspServer({
      project: { profileId: "2.936", words, bindings: {}, documents: { "logic:1": { source } } },
    });
    const { items } = server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "textDocument/diagnostic",
      params: { textDocument: { uri } },
    })!.result as LspOperations["textDocument/diagnostic"];
    assert.deepEqual(
      items!.map((entry) => entry.message),
      [message],
    );
    const [fix] = quickFixes().filter((entry) => !entry.binding && entry.title !== CONSTANT);
    assert.equal(fix && apply(source, fix.edits[0]!), repaired);
    if (repaired) assembleLogic(repaired, { profile, dictionary });
  });
const CONSTANT = "Define as a constant in this file…";

/** What people bring from other tools and languages, and the source after every quick fix. */
const BROUGHT: readonly (readonly [string, readonly string[], string?])[] = [
  [
    'print("You see "\n  "a \\"door\\"."\n  " It is shut.");',
    ["Put this text in one pair of quotes."],
    'print("You see a \\"door\\". It is shut.");',
  ],
  ['print("One " "two");', ["Put this text in one pair of quotes."], 'print("One two");'],
  [
    '#message 1 "One "\n  "two"\nprint(1);',
    ["Put this text in one pair of quotes."],
    '#message 1 "One two"\nprint(1);',
  ],
  [
    'if (said("open" "door")) { return; }',
    ['Add , before "door".'],
    'if (said("open", "door")) { return; }',
  ],
  [
    "if (v30 == 5 and f1 or not f2) { return; }",
    ["Use && for and.", "Use || for or.", "Use ! for not, such as !isset(f30)."],
    "if (v30 == 5 && f1 || ! f2) { return; }",
  ],
  [
    "if (not isset(f1)) { return; }",
    ["Use ! for not, such as !isset(f30)."],
    "if (! isset(f1)) { return; }",
  ],
  [
    "if (not (f1 && f2)) { return; }",
    ["Use ! for not, such as !isset(f30)."],
    "if (! (f1 && f2)) { return; }",
  ],
  ["if (v30 =< 5) { return; }", ["Write <= here."], "if (v30 <= 5) { return; }"],
  ["if (v30=>v31) { return; }", ["Write >= here."], "if (v30>=v31) { return; }"],
  ["set(f1); */\nset(f2);", ["This */ has no matching /*. Remove it."], "set(f1); \nset(f2);"],
  ["++v30;\nset(f1);", ["Write v30++ here."], "v30++;\nset(f1);"],
  ["--v30;", ["Write v30-- here."], "v30--;"],
  ["v30 = v31 *v32;", ["Write v30 *= 5 to multiply a variable."]],
  ...["*v30 = 5;", "set(f1);\n*v30 = v31;", "v30 = *v31;"].map(
    (source) =>
      [
        source,
        [
          "Use lindirectn(v30, 5) to change the variable that v30 points to, or rindirect(v31, v30) to read it.",
        ],
      ] as const,
  ),
];

for (const [source, advice, repaired] of BROUGHT)
  test(`the advice for ${JSON.stringify(source)} holds to the end`, () => {
    let now = source;
    for (const detail of advice) {
      const { diagnostics, quickFixes } = editor(now);
      assert.deepEqual(
        diagnostics.map((entry) => entry.message.replace(/^Line \d+: /, "")),
        [detail],
        now,
      );
      const fix = quickFixes().find((entry) => !entry.binding && entry.title !== CONSTANT);
      assert.equal(fix !== undefined, repaired !== undefined, now);
      if (fix) now = apply(now, fix.edits[0]!);
    }
    if (repaired === undefined) return;
    assert.equal(now, repaired);
    assembleLogic(now, { profile, dictionary });
  });

test("a long text keeps its quick fix short", () => {
  const [fix] = editor(`print("${"One ".repeat(20)}"\n"two");`).quickFixes();
  assert.equal(fix?.title, `Change to "${"One ".repeat(9)}One…`);
});

test("a flag may share its name with a condition and still stand alone in an if", () => {
  const { payload } = assembleLogic("if (f30) { set(f1); }", { profile, dictionary });
  for (const name of ["has", "said", "controller", "posn", "isset", "false"])
    assert.deepEqual(
      assembleLogic(`#define ${name} f30\nif (${name}) { set(f1); }`, { profile, dictionary })
        .payload,
      payload,
      name,
    );
});

test("a project's own names do not move the line an #include warning tells", () => {
  const bindings = { lamp_lit: { kind: "flag", num: 40 }, door_open: { kind: "flag", num: 41 } };
  const source = '#include "defines.txt"\nset(lamp_lit);';
  assert.deepEqual(
    compileProjectLogic(source, { profile, dictionary, bindings }).assembly.diagnostics.map(
      (entry) => entry.message,
    ),
    [
      "Line 1: LOGIC cannot read other files. Copy the lines of defines.txt here, then remove this line.",
    ],
  );
});

test("the agent reads the same line and advice as the editor", () => {
  const result = executeAgentTool(createAgentSessionState(), "write_logic", {
    room: 2,
    source: 'print("Hi.");\nnew_room(2);',
  });
  assert.match(
    result.error ?? "",
    /Line 2: There is no action 'new_room'\. Did you mean new\.room\?/,
  );
});

test("an editor lists every mistake in reading order, and a skipped block adds none", () => {
  const source = [
    "if (door_open) {",
    "  prnt(1);",
    "  set(f30)",
    '  if (said("dor")) { sound(1); }',
    "}",
    "while (isset(f30)) {",
    "  goto nowhere;",
    "}",
    "v30 = 999;",
  ].join("\n");
  assert.deepEqual(
    editor(source).diagnostics.map((entry) => entry.line),
    [1, 2, 3, 4, 4, 6, 9],
  );
});

test("a LOGIC full of mistakes lists the first hundred", () => {
  for (const line of ["v30 = 300;", "goto nowhere;"]) {
    const { diagnostics } = editor(`${line}\n`.repeat(400));
    assert.equal(diagnostics.length, 100, line);
    assert.equal(diagnostics.at(-1)?.line, 100);
  }
});

test("a forgotten brace or quote never advises removing the braces and else that follow", () => {
  const rest = "\n  set(f31);\n} else {\n  set(f34);\n}\n";
  for (const [header, message] of [
    ["if (isset(f30))", "Line 1: Put the commands for this if between { and }."],
    ["if ((isset(f30)) {", "Line 1: Add ) before the {."],
    ['if (said("look)) {', 'Line 1: Add " where this text ends.'],
    ['if (said(look")) {', 'Line 1: Add " where this text ends.'],
    ["while (isset(f30)) {", "Line 1: LOGIC has no while. It runs again every cycle, so use if."],
  ] as const)
    assert.deepEqual(
      editor(header + rest).diagnostics.map((entry) => entry.message),
      [message],
    );
});

test("a line that asks for another file is named first when a name is missing, and only warns when nothing is", () => {
  const message =
    "Line 2: LOGIC cannot read other files. Copy the lines of defines.txt here, then remove this line.";
  const source = 'print("Hi.");\n#include "defines.txt"\nset(lamp_lit);';
  assert.throws(
    () => assembleLogic(source, { profile, dictionary }),
    (error) => error instanceof AssemblerError && error.message === message,
  );
  assert.deepEqual(
    editor(source).diagnostics.map((entry) => [entry.severity, entry.line]),
    [
      ["error", 2],
      ["error", 3],
    ],
  );
  const harmless = 'print("Hi.");\n#include "defines.txt"\nset(f30);';
  assert.deepEqual(
    editor(harmless).diagnostics.map((entry) => [entry.severity, entry.message]),
    [["warning", message]],
  );
  // A plain mistake is its own cause, so the agent hears about that one.
  const missing = 'print("Hi.")\n#include "defines.txt"\nset(f30);';
  assert.throws(
    () => assembleLogic(missing, { profile, dictionary }),
    /^AssemblerError: Line 1: Add ; at the end of this line\.$/,
  );
  assert.deepEqual(
    editor(missing).diagnostics.map((entry) => [entry.severity, entry.line]),
    [
      ["error", 1],
      ["warning", 2],
    ],
  );
});

test("dividing by zero warns where the zero is written, and the game goes on with 0", () => {
  const message = (line: number) =>
    `Line ${line}: Dividing by zero gives 0 here. Original interpreters may do something else.`;
  for (const [source, marked, line] of [
    ["v30 = 7;\ndivn(v30, 0);", "0", 2],
    ["v30 = 7;\nv30 /= 0;", "0", 2],
    ["#define parts 0\nv30 = 7;\ndivn(v30, parts);", "parts", 3],
  ] as const) {
    assert.deepEqual(
      editor(source).diagnostics.map((entry) => [
        entry.severity,
        entry.message,
        source.slice(entry.start, entry.end),
      ]),
      [["warning", message(line), marked]],
      source,
    );
    const container = createContainer();
    container.putResource("logic", 0, assembleLogic(source, { dictionary }).payload);
    const host = {
      print() {},
      displayAt() {},
      statusLine() {},
      takeKeys: () => [],
      takeInputLine: () => null,
    };
    const engine = new Engine(container, host, dictionary);
    engine.tick();
    assert.equal(engine.vars[30], 0, source);
  }
  for (const source of ["divn(v30, 2);", "divv(v30, v31);", "muln(v30, 0);", "v30 = 0;"])
    assert.deepEqual(editor(source).diagnostics, [], source);
});

test("a language client shows dividing by zero as a warning", () => {
  const source = "divn(v30, 0);";
  const server = createLogicLspServer({
    project: { profileId: "2.936", words, bindings: {}, documents: { "logic:1": { source } } },
  });
  const { items } = server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "textDocument/diagnostic",
    params: { textDocument: { uri } },
  })!.result as LspOperations["textDocument/diagnostic"];
  assert.deepEqual(
    items!.map(({ severity, message }) => [severity, message]),
    [[2, "Line 1: Dividing by zero gives 0 here. Original interpreters may do something else."]],
  );
});

test("a plain number where a command reads a variable gets a hint, and stays legal", () => {
  const warnings = (source: string) =>
    editor(source).diagnostics.map(({ severity, message, start, end }) => [
      severity,
      message,
      source.slice(start, end),
    ]);
  const source = "animate.obj(o3);\ncycle.time(o3, 5);";
  assert.deepEqual(warnings(source), [
    ["warning", "Line 2: cycle.time reads a variable here. 5 means v5.", "5"],
  ]);
  const [fix] = editor(source).quickFixes();
  assert.equal(fix!.title, "Change to v5");
  const fixed = apply(source, fix!.edits[0]!);
  assert.equal(fixed, "animate.obj(o3);\ncycle.time(o3, v5);");
  assert.deepEqual(
    assembleLogic(fixed, { dictionary }).payload,
    assembleLogic(source, { dictionary }).payload,
  );
  assert.deepEqual(warnings("if (greatern(5, 3)) { load.pic(v30); }"), [
    ["warning", "Line 1: greatern reads a variable here. 5 means v5.", "5"],
  ]);
  // A number that is a value, a place for a result, or a name of the creator's own.
  for (const plain of [
    "cycle.time(o3, v5);",
    "assignn(v30, 5);",
    "assignn(30, 5);",
    "random(1, 6, 30);",
    "v30 = 5;",
    "if (v30 == 5) { set(f30); }",
    "#define pace 5\ncycle.time(o3, pace);",
  ])
    assert.deepEqual(warnings(plain), [], plain);
});

test("said with a word that the game skips before another word warns that it is never true", () => {
  const known = new Map([...words, ["at", 0], ["the", 0]] as const);
  const snapshot = (source: string) =>
    createProjectLogicLanguageSnapshot({ source, profile, dictionary: known, bindings: {} });
  const heard = (source: string, sentence: string) => {
    const container = createContainer();
    container.putResource("logic", 0, assembleLogic(source, { dictionary: known }).payload);
    // The first pass runs accept.input; the sentence is typed after it.
    const lines = [null, sentence];
    const host = {
      print() {},
      displayAt() {},
      statusLine() {},
      takeKeys: () => [],
      takeInputLine: () => lines.shift() ?? null,
    };
    const engine = new Engine(container, host, known);
    engine.tick();
    engine.tick();
    return engine.flags[30] !== 0;
  };
  const program = (said: string) => `accept.input();\nif (${said}) { set(f30); }`;
  const sentences = ["look at door", "look door", "look xyzzy door", "look the door", "look xyzzy"];
  for (const [said, word, fixed] of [
    ['said("look", "at", "door")', "at", 'said("look", "door")'],
    ['said("the", "look")', "the", 'said("look")'],
    ['said("look", "at", "*")', "at", 'said("look", "*")'],
  ] as const) {
    const source = program(said);
    const { diagnostics } = snapshot(source);
    assert.deepEqual(
      diagnostics.map(({ severity, message, start, end }) => [
        severity,
        message,
        source.slice(start, end),
      ]),
      [
        [
          "warning",
          `Line 2: The game skips "${word}", so this said is never true. Remove "${word}".`,
          `"${word}"`,
        ],
      ],
    );
    const [fix] = snapshot(source).quickFixes();
    assert.equal(fix!.title, `Remove "${word}"`);
    assert.equal(apply(source, fix!.edits[0]!), program(fixed));
    for (const sentence of sentences) assert.equal(heard(source, sentence), false, sentence);
  }
  assert.equal(heard(program('said("look", "door")'), "look at the door"), true);
  // An unknown word stands where the skipped word is, so these lines can be true.
  assert.equal(heard(program('said("look", "at")'), "look xyzzy"), true);
  // Beside another sentence the line still answers.
  const either = 'said("look", "at", "door") || said("look", "door")';
  assert.equal(heard(program(either), "look at door"), true);
  for (const said of [
    'said("look", "at")',
    'said("look", "at", "...")',
    'said("look", "door")',
    either,
  ])
    assert.deepEqual(snapshot(program(said)).diagnostics, [], said);
});
