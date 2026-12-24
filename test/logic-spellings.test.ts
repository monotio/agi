import assert from "node:assert/strict";
import { test } from "node:test";
import { createProjectLogicLanguageSnapshot } from "../src/authoring/projectLanguage.ts";
import { assembleLogic, AssemblerError } from "../src/logic/assembler.ts";
import { disassembleLogic } from "../src/logic/disassembler.ts";
import { formatLogic } from "../src/logic/format.ts";
import { projectOperandInfos } from "../src/logic/projectNames.ts";
import { PROFILES } from "../src/runtime/profile.ts";

/**
 * LOGIC written for AGI Studio or WinAGI compiles to the same bytes as the
 * plain form, so a pasted room runs as its author wrote it.
 */
const profile = PROFILES["2.936"];
const dictionary = new Map([["look", 100]]);
const bytes = (source: string) => [...assembleLogic(source, { profile, dictionary }).payload];

const SPELLINGS: readonly (readonly [string, string, string])[] = [
  ["return with brackets", "return();", "return;"],
  ["goto with brackets", "goto(done);\ndone:\nreturn();", "goto done;\ndone:\nreturn;"],
  ["add 1", "v30++;", "increment(v30);"],
  ["take away 1", "v30--;", "decrement(v30);"],
  ["add a number", "v30 += 2;", "addn(v30, 2);"],
  ["add a variable", "v30 += v31;", "addv(v30, v31);"],
  ["take away a number", "v30 -= 2;", "subn(v30, 2);"],
  ["take away a variable", "v30 -= v31;", "subv(v30, v31);"],
  ["multiply by a number", "v30 *= 2;", "muln(v30, 2);"],
  ["multiply by a variable", "v30 *= v31;", "mulv(v30, v31);"],
  ["divide by a number", "v30 /= 2;", "divn(v30, 2);"],
  ["divide by a variable", "v30 /= v31;", "divv(v30, v31);"],
  [
    "change a defined name",
    "#define score v30\nscore++;\nscore += 2;",
    "increment(v30); addn(v30, 2);",
  ],
  [
    "a name for an actor",
    "#define ego o0\nmove.obj(ego, 5, 90, 1, f30);",
    "move.obj(o0, 5, 90, 1, f30);",
  ],
  [
    "a name for an object",
    "#define key i3\nif (has(key)) { drop(key); }",
    "if (has(i3)) { drop(i3); }",
  ],
  [
    "a name for a message",
    '#message 7 "Hi."\n#define hello m7\nprint(hello);',
    '#message 7 "Hi."\nprint(m7);',
  ],
  ["a name for a string", '#define answer s2\nset.string(answer, "x");', 'set.string(s2, "x");'],
  ["block comment", "/* reset(f1);\n   { */ set(f30); /**/", "set(f30);"],
  ["nested block comment", "/* a /* b */ reset(f1); */ set(f30);", "set(f30);"],
  ["bracket comment", "[ Room 1 {\nset(f30); [ lit", "set(f30);"],
  ["comment marks in text", 'print("[1] /* // */");', '#message 1 "[1] /* // */"\nprint(m1);'],
  [
    "else if",
    "if (isset(f30)) { v31 = 1; } else if (v30 > 2) { v31 = 2; } else { v31 = 3; }",
    "if (isset(f30)) { v31 = 1; } else { if (v30 > 2) { v31 = 2; } else { v31 = 3; } }",
  ],
];

for (const [name, spelling, plain] of SPELLINGS)
  test(`${name}: the same bytes as the plain form`, () => {
    assert.deepEqual(bytes(spelling), bytes(plain));
  });

/** The table of spellings that docs/logic-language.md says are not read, and what it says to write. */
const UNREAD: readonly (readonly [string, string])[] = [
  ['#define hero "Bob"\nprint(hero);', 'print("Bob");'],
  ['print("One "\n  "two");', 'print("One two");'],
  ["*v30 = 5;", "lindirectn(v30, 5);"],
  ["*v30 = v31;", "lindirectv(v30, v31);"],
  ["v30 = *v31;", "rindirect(v30, v31);"],
  ["v30 = v30 + 5;", "v30 += 5;"],
  ["++v30;", "v30++;"],
  ["--v30;", "v30--;"],
  ["if (v30) { return; }", "if (v30 > 0) { return; }"],
  ["f30 = true;", "set(f30);"],
  ["s5 = m20;", "set.string(s5, m20);"],
  [":done\ngoto done;", "done:\ngoto done;"],
];

for (const [spelling, instead] of UNREAD)
  test(`${JSON.stringify(spelling)} is a mistake, and the guide's replacement compiles`, () => {
    assert.throws(() => bytes(spelling), AssemblerError);
    bytes(instead);
  });

// 01 1e inc | 05 1e 02 addn | 07 1e 02 subn | a5 1e 02 muln | a7 1e 02 divn
test("a shorthand writes the original interpreter's own actions", () => {
  assert.deepEqual(
    [
      ...assembleLogic("v30++; v30 += 2; v30 -= 2; v30 *= 2; v30 /= 2;", { profile, dictionary })
        .code,
    ],
    [0x01, 0x1e, 0x05, 0x1e, 0x02, 0x07, 0x1e, 0x02, 0xa5, 0x1e, 0x02, 0xa7, 0x1e, 0x02, 0x00],
  );
});

test("reading a compiled LOGIC back keeps one spelling", () => {
  const { payload } = assembleLogic(
    "/* add */ v30++;\nv30 += 2;\ngoto(done);\nset(f30);\ndone:\nreturn();",
    {
      profile,
      dictionary,
    },
  );
  const source = disassembleLogic(payload, { profile, dictionary });
  assert.match(source, /increment\(v30\);\s+addn\(v30, 2\);\s+goto (\w+);\s+set\(f30\);\s+\1:/);
});

test("formatting lays out the author's own spelling and keeps comments beside their code", () => {
  const source =
    "/* Room 1\n   by me */\nif(isset(f30)){v30 ++;}else if(v30>2){v30+=2; [ more\n}else{goto(done);}\ndone:\n/* last */ return();\n";
  const formatted = [
    "/* Room 1",
    "   by me */",
    "if (isset(f30)) {",
    "  v30++;",
    "} else if (v30 > 2) {",
    "  v30 += 2; [ more",
    "} else {",
    "  goto(done);",
    "}",
    "done:",
    "/* last */ return();",
    "",
  ].join("\n");
  assert.equal(formatLogic(source)[0]?.newText, formatted);
  assert.deepEqual(formatLogic(formatted), []);
});

test("a mistake after a block comment names its own line, and an open comment names where it starts", () => {
  const line = (source: string) => {
    try {
      bytes(source);
    } catch (error) {
      assert.ok(error instanceof AssemblerError);
      return error.message;
    }
    return undefined;
  };
  assert.equal(line("/* one\ntwo */\nset(f30)"), "Line 3: Add ; at the end of this line.");
  assert.equal(
    line("set(f30);\n/* one /* two */\nset(f31);"),
    "Line 2: This /* has no matching */. Add */ where the comment ends.",
  );
  assert.equal(line("f30 += 1;"), "Line 1: f30 is a flag. Use set(f30) or reset(f30).");
});

test("a forgotten brace before else if gives one message", () => {
  const source = "if (isset(f30))\n  set(f31);\n} else if (isset(f32)) {\n  set(f33);\n}\n";
  const { diagnostics } = createProjectLogicLanguageSnapshot({
    source,
    profile,
    dictionary,
    bindings: {},
  });
  assert.deepEqual(
    diagnostics.map((entry) => entry.message),
    ["Line 1: Put the commands for this if between { and }."],
  );
});

test("an interpreter without multiplication says so instead of writing its opcode", () => {
  assert.throws(
    () => assembleLogic("v30 *= 2;", { profile: PROFILES["2.230"], dictionary }),
    /has no action 'muln'/,
  );
});

test("the editor offers nothing inside a comment and commands after one", () => {
  const labels = (source: string) => {
    const at = source.indexOf("^");
    return createProjectLogicLanguageSnapshot({
      source: source.replace("^", ""),
      profile,
      dictionary,
      bindings: {},
    })
      .completeAt(at)
      .map((entry) => entry.label);
  };
  for (const comment of ["/* pri^ */", "/* one\n pri^ */\nreturn;", "[ pri^", "// pri^", "/* pri^"])
    assert.deepEqual(labels(comment), [], comment);
  assert.ok(labels("/* one */ pri^").includes("print"));
});

test("the editor offers a defined name only where its kind fits, and finds its uses", () => {
  const source = "#define ego o0\n#define key i3\ndraw(";
  const snapshot = createProjectLogicLanguageSnapshot({
    source,
    profile,
    dictionary,
    bindings: {},
  });
  const names = snapshot.completeAt(source.length).map((entry) => entry.label);
  assert.ok(names.some((name) => name.includes("ego")));
  assert.ok(!names.some((name) => name.includes("key")));
  const used = "#define ego o0\ndraw(ego);";
  assert.deepEqual(
    createProjectLogicLanguageSnapshot({ source: used, profile, dictionary, bindings: {} })
      .operands.filter((entry) => entry.name === "ego")
      .map((entry) => [entry.kind, entry.num]),
    [
      ["o", 0],
      ["o", 0],
    ],
  );
});

test("Find references marks a shorthand change as Changed", () => {
  const infos = projectOperandInfos({
    profileId: "2.936",
    words: [],
    bindings: { score: { kind: "variable", num: 30 } },
    documents: { "logic:1": { source: "score++;\nscore += v31;\nif (score == 2) { return(); }" } },
  });
  assert.deepEqual(
    infos.find((info) => info.name === "score")!.uses.map((use) => use.role),
    ["Changed", "Changed", "Read"],
  );
});
