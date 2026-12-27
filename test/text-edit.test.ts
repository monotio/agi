import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spliceText } from "../src/logic/textEdit.ts";

describe("spliceText", () => {
  test("applies out-of-order edits and reports landed spans in text order", () => {
    const result = spliceText("0123456789", [
      { start: 5, end: 7, text: "FIVE" },
      { start: 0, end: 2, text: "ZERO" },
    ]);
    assert.equal(result.text, "ZERO234FIVE789");
    assert.deepEqual(result.spans, [
      { start: 0, end: 4 },
      { start: 7, end: 11 },
    ]);
  });

  test("keeps input order for multiple inserts at the same position", () => {
    const result = spliceText("ab", [
      { start: 1, end: 1, text: "first" },
      { start: 1, end: 1, text: "second" },
    ]);
    assert.equal(result.text, "afirstsecondb");
    assert.deepEqual(result.spans, [
      { start: 1, end: 6 },
      { start: 6, end: 12 },
    ]);
  });

  test("allows adjacent edits and an insert right before a replacement", () => {
    const result = spliceText("abcd", [
      { start: 1, end: 3, text: "BC" },
      { start: 1, end: 1, text: "(" },
      { start: 3, end: 4, text: ")D" },
    ]);
    assert.equal(result.text, "a(BC)D");
    assert.deepEqual(result.spans, [
      { start: 1, end: 2 },
      { start: 2, end: 4 },
      { start: 4, end: 6 },
    ]);
  });

  test("rejects overlapping and out-of-range edits", () => {
    assert.throws(
      () =>
        spliceText("abcdef", [
          { start: 1, end: 4, text: "X" },
          { start: 3, end: 5, text: "Y" },
        ]),
      /overlap/,
    );
    assert.throws(() => spliceText("abc", [{ start: -1, end: 1, text: "X" }]), /out of range/);
    assert.throws(() => spliceText("abc", [{ start: 1, end: 4, text: "X" }]), /out of range/);
    assert.throws(() => spliceText("abc", [{ start: 2, end: 1, text: "X" }]), /out of range/);
  });
});
