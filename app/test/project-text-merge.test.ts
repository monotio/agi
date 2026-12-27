import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import { changeEnd, mergeText, textChanges } from "../src/project/projectTextMerge.ts";
import { spliceText } from "../../src/logic/textEdit.ts";

// The rule: two edits of one text are combined when they change different lines with at least
// one unchanged line between them. Lines that touch or overlap are a clash (`undefined`), and
// the part then waits for the creator. The same change on both sides is agreement.
const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join("");
const base = text("one", "two", "three", "four", "five", "six");

test("edits to lines apart from each other are combined", () => {
  const game = text("ONE", "two", "three", "four", "five", "six");
  const mine = text("one", "two", "three", "four", "five", "SIX", "seven");
  assert.equal(
    mergeText(base, game, mine),
    text("ONE", "two", "three", "four", "five", "SIX", "seven"),
  );
});

test("edits to lines that touch are a clash", () => {
  const game = text("one", "TWO", "three", "four", "five", "six");
  const mine = text("one", "two", "THREE", "four", "five", "six");
  assert.equal(mergeText(base, game, mine), undefined);
  // One unchanged line between them is enough.
  const apart = text("one", "two", "three", "FOUR", "five", "six");
  assert.equal(mergeText(base, game, apart), text("one", "TWO", "three", "FOUR", "five", "six"));
});

test("edits to the same line are a clash", () => {
  const game = text("one", "two", "the game's three", "four", "five", "six");
  const mine = text("one", "two", "my three", "four", "five", "six");
  assert.equal(mergeText(base, game, mine), undefined);
});

test("the same change on both sides is agreement", () => {
  const both = text("one", "two", "THREE", "four", "five", "six", "seven");
  assert.equal(mergeText(base, both, both), both);
  // Agreement in one place and separate edits elsewhere still combine.
  const game = text("ONE", "two", "three", "FOUR", "five", "six");
  const mine = text("one", "two", "three", "FOUR", "five", "SIX");
  assert.equal(mergeText(base, game, mine), text("ONE", "two", "three", "FOUR", "five", "SIX"));
});

test("a deletion against an edit of the same lines is a clash", () => {
  const game = text("one", "two", "five", "six");
  const mine = text("one", "two", "three", "my four", "five", "six");
  assert.equal(mergeText(base, game, mine), undefined);
  // A deletion apart from the edit combines.
  const elsewhere = text("ONE", "two", "three", "four", "five", "six");
  assert.equal(mergeText(base, game, elsewhere), text("ONE", "two", "five", "six"));
});

test("both sides adding at the end of the file is a clash, unless they add the same", () => {
  assert.equal(mergeText(base, `${base}the game's line\n`, `${base}my line\n`), undefined);
  assert.equal(mergeText(base, `${base}same\n`, `${base}same\n`), `${base}same\n`);
  // Additions at the start and at the end are apart.
  assert.equal(mergeText(base, `first\n${base}`, `${base}last\n`), `first\n${base}last\n`);
});

test("a text with no newline at the end keeps its ending", () => {
  const open = "one\ntwo\nthree\nfour";
  assert.equal(mergeText(open, "ONE\ntwo\nthree\nfour", open), "ONE\ntwo\nthree\nfour");
  assert.equal(
    mergeText(open, "ONE\ntwo\nthree\nfour", "one\ntwo\nthree\nfour\nfive\n"),
    "ONE\ntwo\nthree\nfour\nfive\n",
  );
  // The game ends the last line; the creator edits that line: the same line, so a clash.
  assert.equal(mergeText(open, `${open}\n`, "one\ntwo\nthree\nFOUR"), undefined);
});

test("Windows line endings are kept line by line", () => {
  const dos = "one\r\ntwo\r\nthree\r\nfour\r\n";
  assert.equal(
    mergeText(dos, "ONE\r\ntwo\r\nthree\r\nfour\r\n", "one\r\ntwo\r\nthree\r\nFOUR\r\n"),
    "ONE\r\ntwo\r\nthree\r\nFOUR\r\n",
  );
  // A side that rewrote every line ending changed every line.
  assert.equal(
    mergeText(dos, "one\ntwo\nthree\nfour\n", "one\r\ntwo\r\nthree\r\nFOUR\r\n"),
    undefined,
  );
});

test("an empty text combines only with agreement or one unchanged side", () => {
  assert.equal(mergeText("", "", ""), "");
  assert.equal(mergeText("", "the game's\n", ""), "the game's\n");
  assert.equal(mergeText("", "", "mine\n"), "mine\n");
  assert.equal(mergeText("", "the game's\n", "mine\n"), undefined);
  assert.equal(mergeText(base, "", base), "");
  assert.equal(mergeText(base, "", text("one", "two", "three", "four", "five", "SIX")), undefined);
});

test("a text too long to compare line by line is a clash, never a guess", () => {
  const long = Array.from({ length: 4000 }, (_, index) => `line ${index}\n`);
  const whole = long.join("");
  // The game changed both ends, so nearly every line has to be compared with every other.
  const ends = ["GAME\n", ...long.slice(1, -1), "GAME\n"].join("");
  const middle = [...long.slice(0, 2000), "MINE\n", ...long.slice(2001)].join("");
  assert.equal(mergeText(whole, ends, middle), undefined);
  // A long text with one small edit on each side still combines.
  const top = ["GAME\n", ...long.slice(1)].join("");
  const bottom = [...long.slice(0, -1), "MINE\n"].join("");
  assert.equal(mergeText(whole, top, bottom), ["GAME\n", ...long.slice(1, -1), "MINE\n"].join(""));
});

const line = fc.constantFrom("a\n", "b\n", "c\n", "d\n", "\n", "a", "a\r\n");
const lines = fc.array(line, { maxLength: 12 }).map((parts) => parts.join(""));

test("when only one side changed, the result is that side", async () => {
  await fc.assert(
    fc.property(lines, lines, (original, changed) => {
      assert.equal(mergeText(original, changed, original), changed);
      assert.equal(mergeText(original, original, changed), changed);
      assert.equal(mergeText(original, changed, changed), changed);
    }),
    { numRuns: 500 },
  );
});

test("swapping the two sides of a clean merge gives the same text", async () => {
  await fc.assert(
    fc.property(lines, lines, lines, (original, game, mine) => {
      assert.equal(mergeText(original, game, mine), mergeText(original, mine, game));
    }),
    { numRuns: 2000 },
  );
});

test("a clean merge holds every line either side added and none that either side removed", async () => {
  const tagged = (tag: string) =>
    fc.array(fc.constantFrom("keep", "drop", "add"), { minLength: 8, maxLength: 8 }).map((ops) => ({
      tag,
      ops,
    }));
  const originals = Array.from({ length: 8 }, (_, index) => `base ${index}\n`);
  const apply = ({ tag, ops }: { tag: string; ops: string[] }) =>
    ops
      .flatMap((op, index) =>
        op === "drop"
          ? []
          : op === "add"
            ? [originals[index]!, `${tag} after ${index}\n`]
            : [originals[index]!],
      )
      .join("");
  await fc.assert(
    fc.property(tagged("game"), tagged("mine"), (game, mine) => {
      const merged = mergeText(originals.join(""), apply(game), apply(mine));
      if (merged === undefined) return;
      for (const side of [game, mine])
        side.ops.forEach((op, index) => {
          if (op === "add") assert.ok(merged.includes(`${side.tag} after ${index}\n`));
          if (op === "drop") assert.ok(!merged.includes(originals[index]!));
        });
    }),
    { numRuns: 1000 },
  );
});

// Rule: Notes of any length that the app accepts can be combined. The longest text is made of
// short lines, far more of them than one call takes as arguments.
test("a text of 300,000 lines combines an edit at its start with one at its end", () => {
  const middle = Array.from({ length: 300_000 }, (_, index) => `${index % 10}\n`);
  const original = ["first\n", ...middle, "last\n"].join("");
  const game = ["first\n", ...middle, "the game's last\n"].join("");
  const mine = ["my first\n", ...middle, "last\n"].join("");
  const started = performance.now();
  assert.equal(
    mergeText(original, game, mine),
    ["my first\n", ...middle, "the game's last\n"].join(""),
  );
  // A merge runs while the creator waits for a change to show.
  assert.ok(performance.now() - started < 5_000);
});

test("a change ends where the caret stands after it", () => {
  for (const [before, after, caret] of [
    ["look at tree", "look at the| tree"],
    ["one\ntwo", "one\n|\ntwo"],
    ["one\ntwo", "one\n  |\ntwo"],
    ["one\n\ntwo", "one|\ntwo"],
    ["one two", "one|"],
    ["", "new|"],
    ["same", "|same"],
  ].map(([from, to]) => [from!, to!.replaceAll("|", ""), to!.indexOf("|")] as const))
    assert.equal(changeEnd(before, after), caret, JSON.stringify(after));
});

// Rule: textChanges returns minimal non-overlapping edits that splice `before` into `after`.
test("textChanges returns minimal edits for insertions, deletions, and same-line changes", () => {
  assert.deepEqual(textChanges(base, base), []);
  assert.deepEqual(textChanges(base, `head\n${base}`), [{ start: 0, end: 0, text: "head\n" }]);
  assert.deepEqual(textChanges(base, text("three", "four", "five", "six")), [
    { start: 0, end: base.indexOf("three"), text: "" },
  ]);
  assert.deepEqual(textChanges(base, `${base}seven\n`), [
    { start: base.length, end: base.length, text: "seven\n" },
  ]);
  assert.deepEqual(textChanges("alpha old omega\n", "alpha much-longer omega\n"), [
    { start: 6, end: 9, text: "much-longer" },
  ]);
});

test("textChanges always splices before into after and stays fast on a 2,000-line LOGIC", async () => {
  await fc.assert(
    fc.property(lines, lines, (before, after) => {
      assert.equal(spliceText(before, textChanges(before, after)).text, after);
    }),
    { numRuns: 500 },
  );
  const big = Array.from({ length: 2000 }, (_, i) => `assignn(v100, ${i % 200});\n`).join("");
  const bigAfter = `${Array.from({ length: 15 }, (_, i) => `// added ${i}\n`).join("")}${big}`;
  const started = performance.now();
  const edits = textChanges(big, bigAfter);
  assert.ok(performance.now() - started < 100);
  assert.equal(spliceText(big, edits).text, bigAfter);
  assert.equal(edits.length, 1);
});
