import { test } from "node:test";
import assert from "node:assert/strict";
import { compileProjectLogic } from "../src/authoring/projectLogic.ts";
import { AssemblerError, assembleLogic } from "../src/logic/assembler.ts";
import { DEFAULT_V2_PROFILE } from "../src/runtime/profile.ts";

const context = {
  profile: DEFAULT_V2_PROFILE,
  dictionary: new Map([["open", 100]]),
  bindings: { door: { num: 50 }, score: { num: 30 } },
};

test("project logic builds real bytes without an agent session and retains source origins", () => {
  const source = "set(door); score = 7; return;";
  const build = compileProjectLogic(source, { ...context, sourceMap: true });
  assert.deepEqual([...build.assembly.code], [12, 50, 3, 30, 7, 0]);
  assert.equal(build.expansion.authored, source);
  assert.equal(build.expansion.prelude, "#define door 50\n#define score 30\n");
  const map = build.assembly.sourceMap!;
  assert.equal(map.source, build.expansion.prelude + source);
  assert.equal(map.entries[0]!.start, build.expansion.authoredStart);
  assert.equal(map.source.slice(map.entries[0]!.start, map.entries[0]!.end), "set(door);");
});

test("a LOGIC that an earlier release could fill with rules keeps its bytes, and an edit where it fits", () => {
  const rule = (test: string) => `if (${test}) { v3 = 4; }\n`;
  const key = rule("have.key() || (isset(f1) && isset(f2))");
  const line = rule("said(5) || (isset(f1) && said(6))");
  const full = /length limit exceeded/;
  for (const [name, source, today, earlier] of [
    ["2,600 rules", key.repeat(2600), true, true],
    // A rule with have.key() takes two bytes more now, and one with two said() one byte less.
    ["almost full", key.repeat(3300) + "v4 = 5;\n".repeat(1000), false, true],
    ["fuller than before", line.repeat(2700), true, false],
  ] as const) {
    const before = () => assembleLogic(source, { ...context, repeatTests: true }).payload;
    const other = Uint8Array.of(1, 0, 0, 0, 0);
    if (earlier) {
      const stored = before();
      const build = compileProjectLogic(source, { ...context, stored });
      assert.deepEqual(build.assembly.payload, stored, `${name}: the stored bytes stay`);
    } else assert.throws(before, full, name);
    // Its bytes are those of another text once the author has changed it.
    const edited = () => compileProjectLogic(source, { ...context, stored: other });
    if (today) assert.ok(edited().assembly.payload.length > 40_000, `${name}: an edit compiles`);
    else assert.throws(edited, full, name);
  }
});

test("source definitions shadow generated bindings and body errors retain authored lines", () => {
  const build = compileProjectLogic("#define door 51\nset(door); return;", context);
  assert.deepEqual([...build.assembly.code], [12, 51, 0]);
  assert.equal(build.expansion.prelude, "#define score 30\n");
  assert.throws(
    () => compileProjectLogic("return;\nunknown();", context),
    (error: unknown) => error instanceof AssemblerError && error.line === 2 && error.col === 1,
  );
});

test("a dotted source definition does not shadow a different project binding", () => {
  const build = compileProjectLogic("#define door.other 51\nset(door); return;", context);
  assert.deepEqual([...build.assembly.code], [12, 50, 0]);
  assert.equal(build.expansion.prelude, "#define door 50\n#define score 30\n");
});
