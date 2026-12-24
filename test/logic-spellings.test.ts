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

// 0b 1e inc | 05 1e 02 addn | 07 1e 02 subn | a5 1e 02 muln | a7 1e 02 divn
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
    /lacks the action 'muln'/,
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
