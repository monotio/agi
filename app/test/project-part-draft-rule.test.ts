import assert from "node:assert/strict";
import { test } from "node:test";
import { readPartDraft } from "../src/project/projectPartDraftRecords.ts";
import { judgePartDraft, partBaseOf } from "../src/project/projectPartDraftRule.ts";

const typed = "print(1);\nprint(2);\n";
const original = "print(1);\n";
const elsewhere = "print(1);\nprint(3);\n";

// An unsaved edit is judged against its own part, never against the whole game.
test("an unsaved edit stays when the game left its part alone", () => {
  assert.equal(
    judgePartDraft({ key: "logic:1", base: partBaseOf(original), game: original, draft: typed }),
    "keep",
  );
  assert.equal(
    judgePartDraft({ key: "view:3", base: null, game: undefined, draft: Uint8Array.of(1, 2) }),
    "keep",
    "a part that exists only as an unsaved edit",
  );
});

test("an edit already in the game shows no change", () => {
  for (const base of [partBaseOf(original), partBaseOf(typed), null, undefined])
    assert.equal(judgePartDraft({ key: "logic:1", base, game: typed, draft: typed }), "hidden");
  assert.equal(
    judgePartDraft({ key: "picture:2", base: undefined, game: undefined, draft: null }),
    "hidden",
    "a removal the game already has",
  );
  assert.equal(
    judgePartDraft({
      key: "world",
      base: undefined,
      game: JSON.stringify({ rooms: { "1": { title: "Hall" } }, launches: { "1": {} } }),
      draft: JSON.stringify({ rooms: { "1": { title: "Hall" } } }),
    }),
    "hidden",
    "Launches are saved with the game and are never an unsaved edit",
  );
});

test("text typed and taken back holds nothing once the game moves on", () => {
  assert.equal(
    judgePartDraft({
      key: "logic:1",
      base: partBaseOf(original),
      game: elsewhere,
      draft: original,
    }),
    "remove",
  );
  assert.equal(
    judgePartDraft({ key: "logic:9", base: null, game: elsewhere, draft: null }),
    "remove",
    "a removal typed over a part the game did not have",
  );
});

test("the creator chooses when the game and the edit both changed a part", () => {
  assert.equal(
    judgePartDraft({ key: "logic:1", base: partBaseOf(original), game: elsewhere, draft: typed }),
    "choose",
  );
  assert.equal(
    judgePartDraft({ key: "logic:1", base: partBaseOf(original), game: undefined, draft: typed }),
    "choose",
    "the game removed a part that has an unsaved edit",
  );
  assert.equal(
    judgePartDraft({ key: "logic:1", base: null, game: elsewhere, draft: typed }),
    "choose",
    "the game gained the part this edit creates",
  );
});

test("an edit with no remembered part waits, or stays when the part has no editor of its own", () => {
  for (const key of ["logic:1", "picture:1", "view:1", "sound:1", "words", "inventory", "notes"])
    assert.equal(judgePartDraft({ key, base: undefined, game: elsewhere, draft: typed }), "choose");
  for (const key of ["world", "bindings", "music", "images", "tests", "references"])
    assert.equal(
      judgePartDraft({ key, base: undefined, game: elsewhere, draft: typed }),
      "keepUnmatched",
    );
});

test("a remembered part is the game's content hash, and text never matches the same bytes", () => {
  assert.match(String(partBaseOf(original)), /^[a-f0-9]{64}$/);
  assert.equal(partBaseOf(undefined), null);
  assert.equal(partBaseOf(null), null);
  assert.notEqual(partBaseOf("A"), partBaseOf(Uint8Array.of(0, 65)));
  assert.equal(partBaseOf(Uint8Array.of(7)), partBaseOf(Uint8Array.of(7)));
});

const row = {
  projectId: "part-drafts/p/logic:1",
  format: "monotio.agi.part-draft",
  version: 1,
  key: "logic:1",
  lifetime: "initial",
  receipt: "r",
  parent: null,
  content: typed,
};

test("a stored edit reads its remembered part, and a missing or damaged one as unknown", () => {
  const base = partBaseOf(original);
  assert.equal(readPartDraft({ ...row, basePart: base })?.basePart, base);
  assert.equal(readPartDraft({ ...row, basePart: null })?.basePart, null);
  assert.equal(readPartDraft(row)?.basePart, undefined, "a row saved before the field existed");
  for (const basePart of ["", "abc", 7, {}, [base], base!.toUpperCase(), `${base}0`]) {
    const read = readPartDraft({ ...row, basePart });
    assert.equal(read?.basePart, undefined);
    assert.equal(read?.content, typed, "the edit itself still reads");
  }
});
