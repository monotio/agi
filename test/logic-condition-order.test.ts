/**
 * A line that said() matched answers no other said(), and have.key() takes the
 * key it reports. So the game asks each of them at most once, and in the order
 * the author wrote (docs/logic-language.md, "Conditions").
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../src/authoring/projectDocuments.ts";
import { captureProjectBuild } from "../src/authoring/projectBuild.ts";
import {
  containerFromResources,
  createContainer,
  openContainer,
} from "../src/container/container.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { disassembleLogic } from "../src/logic/disassembler.ts";
import { buildLogicResource } from "../src/logic/resource.ts";
import { Engine } from "../src/runtime/engine.ts";

const WORDS: Record<string, number> = { hug: 500, cat: 501, open: 502, door: 503 };
const dictionary = new Map(Object.entries(WORDS));

interface Turn {
  readonly line?: string;
  readonly key?: number;
  readonly flags?: Readonly<Record<number, boolean>>;
}

/** Play one turn of a LOGIC 0, noting each said() and have.key() the game asks. */
function play(
  source: string,
  { line, key, flags = {} }: Turn,
): { engine: Engine; asked: string[] } {
  const container = createContainer();
  const game = `accept.input(); ${source}`;
  container.putResource("logic", 0, assembleLogic(game, { dictionary }).payload);
  let typed: string | null = null;
  const keys: number[] = [];
  const engine = new Engine(
    container,
    {
      print() {},
      displayAt() {},
      statusLine() {},
      takeKeys: () => keys.splice(0),
      takeInputLine: () => {
        const next = typed;
        typed = null;
        return next;
      },
    },
    dictionary,
  );
  engine.tick();
  const asked: string[] = [];
  engine.setTraceListener(({ op, args, result }) => {
    if (result === undefined) return;
    if (op === 0x0d) asked.push("have.key");
    if (op === 0x0e) asked.push(args.join(" "));
  });
  for (const [flag, on] of Object.entries(flags)) engine.flags[Number(flag)] = Number(on);
  engine.flags[60] = 0;
  engine.flags[61] = 0;
  if (line !== undefined) typed = line;
  if (key !== undefined) keys.push(key);
  engine.tick();
  return { engine, asked };
}

const answers = (condition: string, turn: Turn): boolean =>
  play(`if (${condition}) { set(f60); }`, turn).engine.flags[60] === 1;

test("a line answers the said() that matches it, whatever the other half of the condition says", () => {
  const hug = 'said("hug") || (isset(f50) && said("hug", "*"))';
  for (const near of [false, true]) {
    assert.equal(answers(hug, { line: "hug", flags: { 50: near } }), true, `hug, f50 ${near}`);
    assert.equal(answers(hug, { line: "hug cat", flags: { 50: near } }), near);
    assert.equal(answers(hug, { line: "cat", flags: { 50: near } }), false);
  }
  const open = 'said("open", "door") || (isset(f50) && said("open"))';
  assert.equal(answers(open, { line: "open door", flags: { 50: false } }), true);
  assert.equal(answers(open, { line: "open", flags: { 50: false } }), false);
  assert.equal(answers(open, { line: "open", flags: { 50: true } }), true);
  // The negated form leaves the other branch to the same line.
  const neither = `!(${open})`;
  assert.equal(answers(neither, { line: "open door", flags: { 50: false } }), false);
  assert.equal(answers(neither, { line: "open", flags: { 50: false } }), true);
});

test("a rule that also looks for unknown words answers, and leaves no second answer", () => {
  // "*" stands for an unknown word too, and v9 is then the place of that word.
  const look = 'said("open", "*") || (equaln(v9, 0) && said("hug"))';
  for (const line of ["open xyzzy", "open door", "hug"])
    assert.equal(answers(look, { line }), true, line);
  assert.equal(answers(look, { line: "hug xyzzy" }), false);
  // The usual last rule of a LOGIC, for a line that nothing answered.
  const last = "if (isset(f2) && !isset(f4)) { set(f61); }";
  for (const [other, turn] of [
    ["isset(f50)", { flags: { 50: true } }],
    ["have.key()", { key: 65 }],
  ] as const) {
    const source = `if (said("hug", "cat") || (equaln(v9, 0) && ${other})) { set(f60); } ${last}`;
    const { engine } = play(source, { line: "hug cat", ...turn });
    assert.deepEqual([engine.flags[60], engine.flags[61]], [1, 0], other);
  }
});

test("one of the two blocks runs, with an else as without", () => {
  const source = `if ((said("hug") || (isset(f50) && said("cat"))) && !isset(f51)) { set(f60); } else { set(f61); }`;
  for (const [turn, yes] of [
    [{ line: "hug" }, true],
    [{ line: "cat" }, false],
    [{ line: "cat", flags: { 50: true } }, true],
    [{ line: "hug", flags: { 51: true } }, false],
  ] as const) {
    const { engine } = play(source, turn);
    assert.deepEqual([engine.flags[60], engine.flags[61]], [Number(yes), Number(!yes)]);
  }
});

test("have.key() is asked first when it is written first, so the key counts", () => {
  const source = "if (have.key() || (isset(f50) && isset(f51))) { set(f60); }";
  const { engine, asked } = play(source, { key: 65, flags: { 50: true, 51: true } });
  assert.deepEqual(asked, ["have.key"]);
  assert.equal(engine.vars[19], 65, "the game reads the key it was given");
  assert.equal(engine.flags[60], 1);
});

test("parts that ask are joined by plain AGI jumps, and every other condition keeps its form", () => {
  const code = (source: string) => [...assembleLogic(source, { dictionary }).code];
  assert.deepEqual(code('if (said("hug") || (isset(f50) && said("cat"))) { set(f60); }'), [
    ...[0xff, 0x0e, 1, 0xf4, 1, 0xff, 3, 0], // said("hug"): no goes on to the next if
    ...[0xfe, 10, 0], // yes jumps over that if to set(f60)
    ...[0xff, 7, 50, 0x0e, 1, 0xf5, 1, 0xff, 2, 0], // f50 and said("cat"): no skips the block
    ...[0x0c, 60, 0],
  ]);
  // One AND of OR groups already asks these once, in order.
  assert.deepEqual(
    code('if (isset(f50) && (said("hug") || said("cat"))) { set(f60); }'),
    [0xff, 7, 50, 0xfc, 0x0e, 1, 0xf4, 1, 0x0e, 1, 0xf5, 1, 0xfc, 0xff, 2, 0, 0x0c, 60, 0],
  );
});

test("every shape of condition asks what a reader would ask, left to right, once", () => {
  // Patterns that overlap on "hug", each used at most once in a condition.
  const patterns = ['"hug"', '"*"', '"hug", "*"', '"..."', '"cat"'];
  const lines: Record<string, readonly string[]> = {
    hug: ['"hug"', '"*"', '"..."'],
    "hug cat": ['"hug", "*"', '"..."'],
    cat: ['"cat"', '"*"', '"..."'],
    door: ['"*"', '"..."'],
    xyzzy: ['"*"', '"..."'],
    "hug xyzzy": ['"hug", "*"', '"..."'],
  };
  const ids: Record<string, string> = {
    '"hug"': "500",
    '"*"': "1",
    '"hug", "*"': "500 1",
    '"..."': "9999",
    '"cat"': "501",
  };
  type Ask = (test: string) => boolean;
  interface Shape {
    readonly text: string;
    readonly holds: (ask: Ask) => boolean;
  }
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const shape = (depth: number, left: string[]): Shape => {
    const not = pick(4) === 0;
    let made: Shape;
    if (depth === 0 || pick(4) === 0) {
      const flag = `f${50 + pick(4)}`;
      const said = pick(2) === 0 ? left.splice(pick(left.length), 1)[0] : undefined;
      const seen = flag === "f53" ? "equaln(v9, 0)" : `isset(${flag})`;
      const text = said === undefined ? seen : `said(${said})`;
      made = { text, holds: (ask) => ask(said ?? flag) };
    } else {
      const parts = Array.from({ length: 2 + pick(2) }, () => shape(depth - 1, left));
      const and = pick(2) === 0;
      made = {
        text: `(${parts.map(({ text }) => text).join(and ? " && " : " || ")})`,
        holds: (ask) =>
          and ? parts.every((part) => part.holds(ask)) : parts.some((part) => part.holds(ask)),
      };
    }
    return not ? { text: `!${made.text}`, holds: (ask) => !made.holds(ask) } : made;
  };
  let jumped = 0;
  for (let round = 0; round < 250; round++) {
    const { text, holds } = shape(3, [...patterns]);
    const source = `if (${text}) { set(f60); } else { set(f61); }`;
    const built = assembleLogic(source, { dictionary, sourceMap: true });
    const jumps = built.sourceMap!.entries.filter(({ kind }) => kind === "generated-jump").length;
    if (jumps > 1) jumped++; // the else is one
    assert.equal(
      built.sourceMap!.entries.filter(({ kind }) => kind === "if").length,
      1,
      "one written if is one place to stop",
    );
    assert.deepEqual(
      assembleLogic(disassembleLogic(built.payload, { dictionary }), { dictionary }).payload,
      built.payload,
      `reads back: ${text}`,
    );
    for (const line of Object.keys(lines)) {
      const bits = pick(8);
      const flags = { 50: !!(bits & 1), 51: !!(bits & 2), 52: !!(bits & 4) };
      const asked: string[] = [];
      let matched = false;
      const expected = holds((name) => {
        if (name === "f53") return !line.includes("xyzzy");
        if (name.startsWith("f")) return flags[Number(name.slice(1)) as 50 | 51 | 52];
        asked.push(ids[name]!);
        const yes = !matched && lines[line]!.includes(name);
        matched ||= yes;
        return yes;
      });
      const played = play(source, { line, flags });
      const at = `${text} for "${line}" with ${bits.toString(2)}`;
      assert.deepEqual(played.asked, asked, at);
      assert.deepEqual(
        [played.engine.flags[60], played.engine.flags[61]],
        [Number(expected), Number(!expected)],
        at,
      );
    }
  }
  assert.ok(jumped > 40, "the shapes include ones that need jumps");
});

test("a flag may be asked again, so one if in the written order is enough for a later have.key()", () => {
  assert.deepEqual(
    [
      ...assembleLogic("if (v11 > 2 || (isset(f50) && have.key())) { set(f60); }", { dictionary })
        .code,
    ],
    [
      ...[0xff, 0xfc, 5, 11, 2, 7, 50, 0xfc], // v11 > 2 or f50
      ...[0xfc, 5, 11, 2, 0x0d, 0xfc, 0xff, 2, 0], // and v11 > 2 or have.key()
      ...[0x0c, 60, 0],
    ],
  );
});

test("in every shape of condition the bytes take the keys that the text takes, in its order", () => {
  type Test = { text: string; ask: (flags: number, key: () => boolean) => boolean };
  let seed = 11;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const made = (depth: number): Test => {
    if (depth === 0 || pick(4) === 0) {
      if (pick(9) < 4) return { text: "have.key()", ask: (_, key) => key() };
      const bit = pick(5);
      return { text: `isset(f${50 + bit})`, ask: (flags) => ((flags >> bit) & 1) === 1 };
    }
    const one = made(depth - 1);
    if (pick(6) === 0) return { text: `!(${one.text})`, ask: (...with_) => !one.ask(...with_) };
    const two = made(depth - 1);
    return pick(2) === 0
      ? {
          text: `(${one.text} && ${two.text})`,
          ask: (...with_) => one.ask(...with_) && two.ask(...with_),
        }
      : {
          text: `(${one.text} || ${two.text})`,
          ask: (...with_) => one.ask(...with_) || two.ask(...with_),
        };
  };
  /** Run `if (…) { set(f60); }` from the encoding in the agi-re "Logic Bytecode" chapter. */
  const run = (code: Uint8Array, flags: number, key: () => boolean): boolean => {
    let pc = 0;
    const jump = () => {
      pc += 2 + (((code[pc]! | (code[pc + 1]! << 8)) << 16) >> 16);
    };
    for (;;) {
      const op = code[pc++];
      if (op === 0) return false;
      if (op === 0x0c) return true;
      if (op === 0xfe) jump();
      else {
        let holds = true;
        let any: boolean | null = null;
        let not = false;
        for (let test = code[pc++]; test !== 0xff; test = code[pc++]) {
          if (test === 0xfd) not = true;
          else if (test === 0xfc) {
            if (any === false) holds = false;
            any = any === null ? false : null;
          } else {
            const flag = test === 0x0d ? 0 : code[pc++]! - 50;
            if (holds && any !== true) {
              const yes = (test === 0x0d ? key() : ((flags >> flag) & 1) === 1) !== not;
              if (any === null) holds = yes;
              else any = yes;
            }
            not = false;
          }
        }
        if (holds) pc += 2;
        else jump();
      }
    }
  };
  for (let round = 0; round < 6000; round++) {
    const { text, ask } = made(3);
    const { code } = assembleLogic(`if (${text}) { set(f60); }`, { dictionary });
    for (let flags = 0; flags < 32; flags++)
      for (const presses of [0, 1, 2]) {
        const taken = (by: (key: () => boolean) => boolean) => {
          let left = presses;
          const answer = by(() => left > 0 && left-- > 0);
          return `${answer}, ${left} left`;
        };
        const read = taken((key) => ask(flags, key));
        const played = taken((key) => run(code, flags, key));
        if (played !== read)
          assert.equal(played, read, `${text}, flags ${flags.toString(2)}, ${presses} presses`);
      }
  }
});

test("a LOGIC stored by an earlier release keeps its bytes until its text changes", () => {
  const rule = 'if (said("hug") || (isset(f50) && said("cat"))) { set(f60); }';
  // The one if of earlier releases: (f50 or hug) and (cat or hug).
  const stored = buildLogicResource(
    Uint8Array.from([
      ...[0xff, 0xfc, 7, 50, 0x0e, 1, 0xf4, 1, 0xfc],
      ...[0xfc, 0x0e, 1, 0xf5, 1, 0x0e, 1, 0xf4, 1, 0xfc, 0xff, 2, 0, 0x0c, 60, 0],
    ]),
    [],
  );
  assert.notDeepEqual(assembleLogic(rule, { dictionary }).payload, stored);
  const container = containerFromResources({ logic: new Map([[0, stored]]) });
  container.putFile(
    "WORDS.TOK",
    buildWordsTok(Object.entries(WORDS).map(([word, id]) => ({ word, id }))),
  );
  const files = Object.fromEntries(container.files);

  const read = readProjectDocuments({
    files,
    profileId: "2.936",
    sources: { "logic:0": rule },
    bindings: {},
  });
  assert.deepEqual(read.diagnostics, []);
  assert.equal(read.documents["logic:0"], rule, "the author's text opens as it was written");
  const build = captureProjectBuild({
    files,
    profileId: "2.936",
    sources: { 0: rule },
    bindings: {},
  });
  assert.equal(build.logics[0]!.sourceMap!.codeLength, 25, "breakpoints follow the stored bytes");

  type Documents = Readonly<Record<string, string | Uint8Array>>;
  const logicOf = (documents: Documents, saved?: Documents) =>
    openContainer(
      compileProjectDocuments({
        files,
        profileId: "2.936",
        documents,
        ...(saved ? { base: { documents: saved, profileId: "2.936" } } : {}),
      }).files(),
    ).getResource("logic", 0);
  assert.deepEqual(logicOf(read.documents), stored, "when the project opens");
  assert.deepEqual(logicOf(read.documents, read.documents), stored, "when another part changes");
  const wave = JSON.stringify([...Object.entries(WORDS), ["wave", 504]]);
  assert.deepEqual(
    logicOf({ ...read.documents, words: wave }, read.documents),
    stored,
    "a new word",
  );
  // Any change to its text gives the LOGIC the form that asks once.
  const fresh = (source: string) => assembleLogic(source, { dictionary }).payload;
  for (const changed of [
    rule.replace("f60", "f61"),
    `// Hug or cat\n${rule}`,
    'if ((isset(f50) && said("cat")) || said("hug")) { set(f60); }',
  ])
    assert.deepEqual(
      logicOf({ ...read.documents, "logic:0": changed }, read.documents),
      fresh(changed),
      changed,
    );
});
