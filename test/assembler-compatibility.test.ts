import { test } from "node:test";
import assert from "node:assert/strict";
import { createContainer } from "../src/container/container.ts";
import { assembleLogic, AssemblerError } from "../src/logic/assembler.ts";
import { buildLogicResource } from "../src/logic/resource.ts";
import { Engine, type EngineHost } from "../src/runtime/engine.ts";

/**
 * Compatibility characterizations for the traps internals edits break first:
 * #define aliases are numbers, a condition asks said() and have.key() once,
 * and a matched input can be consumed only once. Every byte array is
 * hand-computed from the agi-re "Logic Bytecode" encoding — 0xff opens and
 * closes a condition list, 0xfc wraps an OR group, 0xfd negates, deltas are
 * s16le relative to the byte after the delta — never captured from output.
 */

const DICT = new Map([
  ["look", 100],
  ["door", 200],
  ["open", 300],
]);

function code(source: string): number[] {
  return [...assembleLogic(source, { dictionary: DICT }).code];
}

test("#define aliases stay numeric constants; only a vN ref is a variable", () => {
  // `v9 = STEP` lowers to assignn(v9, 7): the alias is an immediate, not a
  // variable, so the `=` sugar picks assignn even though STEP happens to be 7.
  //   03 09 07 = assignn v9, 7     00 = return
  assert.deepEqual(code("#define STEP 7\nv9 = STEP;\nreturn;"), [0x03, 0x09, 0x07, 0x00]);
  // The same index spelled v7 picks assignv — same operand byte, other opcode.
  //   04 09 07 = assignv v9, v7    00 = return
  assert.deepEqual(code("v9 = v7;\nreturn;"), [0x04, 0x09, 0x07, 0x00]);
  // On the left of `=` the alias DOES name a variable — the destination —
  // so `STEP = v9` is assignv v7, v9, the opposite operand role of `v9 = STEP`.
  assert.deepEqual(code("#define STEP 7\nSTEP = v9;\nreturn;"), [0x04, 0x07, 0x09, 0x00]);
  // An explicit action takes the alias at face value: the constant lands in
  // the var operand slot, so `assignv(v1, STEP)` assembles to assignv v1, v7.
  assert.deepEqual(code("#define STEP 7\nassignv(v1, STEP);"), [0x04, 0x01, 0x07, 0x00]);

  // A comparison's left operand must be a typed ref; a bare number cannot
  // drive one, so `STEP == v1` is rejected where STEP was written (2:5).
  assert.throws(
    () => assembleLogic("#define STEP 7\nif (STEP == v1) { return; }", { dictionary: DICT }),
    (e: unknown) =>
      e instanceof AssemblerError &&
      e.line === 2 &&
      e.col === 5 &&
      /Compare a variable with a number/.test(e.message),
  );
  // On the right the constant is fine: v1 == STEP lowers to equaln(v1, 7).
  //   ff 01 01 07 ff | 01 00 | 00   — false-delta 1 skips the 1-byte return.
  assert.deepEqual(
    code("#define STEP 7\nif (v1 == STEP) { return; }"),
    [0xff, 0x01, 0x01, 0x07, 0xff, 0x01, 0x00, 0x00, 0x00],
  );
  // The flag-comparison rewrite reads the alias as its number: f5 == ON with
  // ON bound to 1 folds to isset f5 (0x07 05), no comparison remains.
  assert.deepEqual(
    code("#define ON 1\nif (f5 == ON) { return; }"),
    [0xff, 0x07, 0x05, 0xff, 0x01, 0x00, 0x00, 0x00],
  );

  // A define whose name collides with ref syntax is unreachable: `f9` parses
  // as flag 9 before defines are consulted, so `set(f9)` sets flag 9 — the
  // binding for 77 is silently dead. 0c 09 = set f9.
  assert.deepEqual(code("#define f9 77\nset(f9);"), [0x0c, 0x09, 0x00]);
});

// said("open", "door"): 0e 02 + word ids 300 and 200 as u16le.
const SAID = [0x0e, 0x02, 0x2c, 0x01, 0xc8, 0x00];

test("a condition asks said and have.key once, however it is written", () => {
  // One `if` for each part of the ||, in the written order. No to the first
  // part skips its goto (delta 3); yes takes the goto to the block.
  assert.deepEqual(code('if (said("open", "door") || (isset(f1) && isset(f2))) { return; }'), [
    ...[0xff, ...SAID, 0xff, 0x03, 0x00], // PC 0:  the line
    ...[0xfe, 0x08, 0x00], //                PC 10: goto the block at 21
    ...[0xff, 0x07, 0x01, 0x07, 0x02, 0xff, 0x01, 0x00], // PC 13: f1 and f2
    ...[0x00, 0x00], //                      PC 21: early return, implicit return
  ]);
  assert.deepEqual(code('if ((isset(f1) && isset(f2)) || said("open", "door")) { return; }'), [
    ...[0xff, 0x07, 0x01, 0x07, 0x02, 0xff, 0x03, 0x00],
    ...[0xfe, 0x0a, 0x00],
    ...[0xff, ...SAID, 0xff, 0x01, 0x00],
    ...[0x00, 0x00],
  ]);
  assert.deepEqual(code("if (have.key() || (isset(f1) && isset(f2))) { return; }"), [
    ...[0xff, 0x0d, 0xff, 0x03, 0x00],
    ...[0xfe, 0x08, 0x00],
    ...[0xff, 0x07, 0x01, 0x07, 0x02, 0xff, 0x01, 0x00],
    ...[0x00, 0x00],
  ]);
});

class InputHost implements EngineHost {
  line: string | null = null;
  print(): void {}
  displayAt(): void {}
  statusLine(): void {}
  takeInputLine(): string | null {
    const line = this.line;
    this.line = null;
    return line;
  }
  takeKeys(): number[] {
    return [];
  }
}

const RULE = `
  accept.input();
  if (said("open", "door") || (isset(f100) && isset(f101))) { assignn(v100, 1); }
  if (isset(f4)) { assignn(v101, 1); }
  return;
`;

// The same rule as released versions compiled it: one condition list,
// (f100 || said) && (f101 || said), which holds the said twice.
const RELEASED = buildLogicResource(
  Uint8Array.from([
    0x78, // accept.input
    ...[0xff, 0xfc, 0x07, 0x64, ...SAID, 0xfc, 0xfc, 0x07, 0x65, ...SAID, 0xfc, 0xff, 0x03, 0x00],
    ...[0x03, 0x64, 0x01], // assignn v100, 1
    ...[0xff, 0x07, 0x04, 0xff, 0x03, 0x00, 0x03, 0x65, 0x01], // f4: assignn v101, 1
    0x00,
  ]),
  [],
);

/** Boot pass runs accept.input(); "open door" lands in the second pass. */
function play(logic: Uint8Array, flags: readonly number[]): [answered: number, consumed: number] {
  const container = createContainer();
  container.putResource("logic", 0, logic);
  const host = new InputHost();
  const engine = new Engine(container, host, DICT);
  engine.tick();
  for (const flag of flags) engine.flags[flag] = 1;
  host.line = "open door";
  engine.tick();
  return [engine.vars[100]!, engine.vars[101]!];
}

test("a condition that asks said once answers the line it matches", () => {
  // A match latches f4: the consumed-input contract recorded in
  // docs/fidelity.md, "Original parser unknown-word audit".
  const { payload } = assembleLogic(RULE, { dictionary: DICT });
  assert.deepEqual(play(payload, []), [1, 1], "no flag held: the line alone is enough");
  assert.deepEqual(play(payload, [100]), [1, 1]);
  assert.deepEqual(play(payload, [100, 101]), [1, 1], "said is written first, so it is asked");
});

test("bytecode compiled by a released version runs as before: a second said sees nothing", () => {
  const released = assembleLogic(RULE, { dictionary: DICT, repeatTests: true });
  assert.deepEqual(released.payload, RELEASED, "the text is still known by its released bytes");
  // Clause 1's said matches and latches f4, so clause 2's copy evaluates
  // false. The second number proves the line was consumed, not unmatched.
  assert.deepEqual(play(RELEASED, []), [0, 1]);
  // Clause 1 short-circuits on f100 and steps over its said, so clause 2's
  // copy still sees the unconsumed line and matches.
  assert.deepEqual(play(RELEASED, [100]), [1, 1]);
  // Every said is skipped: the line parses but is never consumed.
  assert.deepEqual(play(RELEASED, [100, 101]), [1, 0]);
});
