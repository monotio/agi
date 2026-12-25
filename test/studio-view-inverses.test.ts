import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_V2_PROFILE } from "../src/runtime/profile.ts";
import { openViewDocument, type ViewDocument } from "../src/view/viewDocument.ts";
import { applyViewEdit, type ViewEdit } from "../src/studio/view/viewOperations.ts";
import { mirroredView } from "./studio-view-fixture.ts";

const open = () => openViewDocument(mirroredView(), DEFAULT_V2_PROFILE);

function applied(document: ViewDocument, op: ViewEdit): ViewDocument {
  const result = applyViewEdit(document, op);
  if ("error" in result) assert.fail(result.error);
  return result.document;
}

const displays = (document: ViewDocument) =>
  document.loops.map((loop) => [loop.alias, ...loop.cels.map((cel) => [...cel.pixels])]);

const paint = (loop: number, color: number, propagate = false): ViewEdit => ({
  type: "setPixels",
  loop,
  cel: 0,
  changes: [{ x: 0, y: 0, color }],
  propagate,
});

describe("view edits and their inverses", () => {
  // Each pair returns to the original display; `bytes` records whether the
  // encoded payload also returns to the original bytes.
  const pairs: [string, ViewEdit, ViewEdit, boolean][] = [
    ["paint", paint(2, 4), paint(2, 5), true],
    ["propagated paint", paint(0, 7, true), paint(0, 1, true), true],
    ["isolating paint", paint(1, 7), paint(1, 2), false],
    [
      "horizontal flip",
      { type: "flipCel", loop: 2, cel: 1, axis: "h" },
      { type: "flipCel", loop: 2, cel: 1, axis: "h" },
      true,
    ],
    [
      "shift",
      { type: "shiftCel", loop: 2, cel: 1, dx: 2, dy: 1 },
      { type: "shiftCel", loop: 2, cel: 1, dx: -2, dy: -1 },
      true,
    ],
    [
      "resize",
      { type: "resizeCel", loop: 2, cel: 1, width: 6, height: 4 },
      { type: "resizeCel", loop: 2, cel: 1, width: 3, height: 2 },
      true,
    ],
    [
      "recolor",
      { type: "recolor", scope: "view", from: 1, to: 9 },
      { type: "recolor", scope: "view", from: 9, to: 1 },
      true,
    ],
    [
      "transparent colour",
      { type: "setTransparent", loop: 2, cel: 0, color: 3 },
      { type: "setTransparent", loop: 2, cel: 0, color: 15 },
      true,
    ],
    ["add cel", { type: "addCel", loop: 2, at: 2 }, { type: "deleteCel", loop: 2, cel: 2 }, true],
    [
      "move cel",
      { type: "moveCel", loop: 2, cel: 0, to: 1 },
      { type: "moveCel", loop: 2, cel: 1, to: 0 },
      true,
    ],
    ["add loop", { type: "addLoop", at: 1 }, { type: "deleteLoop", loop: 1 }, true],
    [
      "delete the carrier",
      { type: "deleteLoop", loop: 0 },
      { type: "addLoop", at: 0, mirrorOf: 0 },
      true,
    ],
    ["unlink", { type: "unlinkMirror", loop: 1 }, { type: "linkMirror", loop: 1, of: 0 }, true],
  ];
  for (const [name, edit, inverse, bytes] of pairs)
    it(`${name} then its inverse restores the display${bytes ? " and the bytes" : ""}`, () => {
      const original = open();
      const edited = applied(original, edit);
      assert.notDeepEqual(displays(edited), displays(original));
      const restored = applied(edited, inverse);
      const pixels = (document: ViewDocument) =>
        document.loops.map((loop) => loop.cels.map((cel) => [...cel.pixels]));
      assert.deepEqual(pixels(restored), pixels(original));
      assert.equal(
        restored.payload.length === original.payload.length &&
          restored.payload.every((byte, i) => byte === original.payload[i]),
        bytes,
      );
    });
});
