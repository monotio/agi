import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { buildView } from "../../src/view/view.ts";
import { readViewReviewSide, stepViewReviewCel, viewReviewLoops } from "../src/agent/viewReview.ts";

const cel = { width: 3, height: 1, pixels: [0, 4, 5] };
const decode = (bytes: Uint8Array | null) => readViewReviewSide(() => bytes, DEFAULT_V2_PROFILE);

test("the first changed loop can follow unchanged loops with different encodings", () => {
  const before = decode(
    buildView({ loops: [{ cels: [cel] }, { mirrorLoop: 0 }, { cels: [cel] }] }),
  );
  const after = decode(
    buildView({
      loops: [
        { cels: [{ ...cel, transparentColor: 1, pixels: [1, 4, 5] }] },
        { cels: [{ ...cel, pixels: [5, 4, 0] }] },
        { cels: [{ ...cel, pixels: [0, 4, 6] }] },
      ],
    }),
  );
  const loops = viewReviewLoops(before, after);
  assert.deepEqual(
    loops.map(({ changed }) => changed),
    [false, false, true],
  );
  assert.deepEqual(loops[1]?.before?.[0]?.pixels, Uint8Array.of(5, 4, 0));
});

test("both stages fit every cel using the widest and tallest frames in the loop", () => {
  const wider = { width: 5, height: 1, pixels: [4, 4, 4, 0, 0] };
  const taller = { width: 3, height: 2, pixels: [4, 4, 4, 0, 0, 0] };
  const before = decode(buildView({ loops: [{ cels: [cel, wider] }] }));
  const after = decode(buildView({ loops: [{ cels: [cel, taller] }, { cels: [cel] }] }));
  assert.deepEqual(
    viewReviewLoops(before, after).map(({ changed, width, height }) => ({
      changed,
      width,
      height,
    })),
    [
      { changed: true, width: 5, height: 2 },
      { changed: true, width: 3, height: 1 },
    ],
  );
  assert.deepEqual(
    viewReviewLoops(after, before).map(({ changed }) => changed),
    [true, true],
  );
});

test("an absent, unreadable or empty side leaves the other side available", () => {
  const valid = decode(buildView({ loops: [{ cels: [cel] }] }));
  const missing = decode(null);
  const empty = decode(Uint8Array.of(0, 0, 1, 0, 0, 7, 0, 0));
  const unreadable = decode(Uint8Array.of(0, 0, 1, 0, 0, 7, 0));
  assert.equal(missing.status, "missing");
  assert.equal(empty.status, "ready");
  assert.equal(unreadable.status, "unreadable");
  assert.equal(
    readViewReviewSide(() => {
      throw new Error("Unreadable container entry");
    }, DEFAULT_V2_PROFILE).status,
    "unreadable",
  );
  for (const before of [missing, empty, unreadable]) {
    const [loop] = viewReviewLoops(before, valid);
    assert.equal(loop?.before?.length ?? 0, 0);
    assert.deepEqual(loop?.after?.[0]?.pixels, Uint8Array.of(0, 4, 5));
  }
  assert.equal(viewReviewLoops(valid, missing)[0]?.changed, true);
  assert.equal(viewReviewLoops(undefined, valid)[0]?.changed, false);
});

test("one tick advances each side and wraps at its own cel count", () => {
  let before = 0;
  let after = 0;
  const pairs = [];
  for (let tick = 0; tick < 7; tick++) {
    pairs.push([before, after]);
    before = stepViewReviewCel(before, 4, 1);
    after = stepViewReviewCel(after, 6, 1);
  }
  assert.deepEqual(pairs, [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
    [0, 4],
    [1, 5],
    [2, 0],
  ]);
  assert.equal(stepViewReviewCel(0, 4, -1), 3);
  assert.equal(stepViewReviewCel(0, 1, 1), 0);
  assert.equal(stepViewReviewCel(0, 0, -1), 0);
});
