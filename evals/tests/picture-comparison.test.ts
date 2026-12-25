import assert from "node:assert/strict";
import { test } from "node:test";
import { computePictureMetrics } from "../../src/picture/metrics.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { fixtureSkip, KNOWN_GAME_HASH } from "../../test/fixtures.ts";
import { loadGame } from "../../test/game-fixture.ts";
import { scoreImageStyle } from "../lib/image-style-score.ts";
import {
  analyzePictureStructure,
  annotatePictureSource,
  comparePictureMetrics,
  comparePictureStructure,
  histogramDistance,
} from "../lib/picture-comparison.ts";

const POINTS = new Uint8Array([0xf0, 3, 0xf9, 0x27, 0xfa, 11, 12, 20, 21, 0xff]);

const PICTURE_FIXTURES = [
  { alias: "kq1", hash: KNOWN_GAME_HASH.KQ1 },
  { alias: "kq2", hash: KNOWN_GAME_HASH.KQ2 },
  { alias: "kq3", hash: KNOWN_GAME_HASH.KQ3 },
] as const;

const close = (a: number, b: number): void => {
  assert.ok(Math.abs(a - b) < 1e-9, `expected ${b}, got ${a}`);
};

test("analyzePictureStructure counts a hand-built stream", () => {
  const { bytes } = compilePictureSource(
    [
      "vis 1",
      "pri 4",
      "rect 0,0 159,40",
      "fill 80,20 10,10",
      "vis off",
      "pri 9",
      "line 0,50 159,50", // priority-only pass
      "vis 2",
      "rel 5,5 1,1 1,-1",
      "xcorner 3,3 10 12",
      "pen 1 stipple",
      "plot 7 1,1 9 2,2",
      "end",
    ].join("\n"),
  );
  const st = analyzePictureStructure(bytes);
  assert.equal(st.commands, 13); // 12 drawing/state commands + end
  assert.equal(st.lines, 2);
  assert.equal(st.relLines, 1);
  assert.equal(st.cornerLines, 1);
  assert.equal(st.fills, 1);
  assert.equal(st.fillSeeds, 2);
  assert.equal(st.plots, 2);
  // rect: 5 points -> 4 segments; line: 2 points -> 1; rel: 2 deltas; xcorner: 2 steps.
  assert.equal(st.segments, 4 + 1 + 2 + 2);
  assert.deepEqual(st.visualColours, [1, 2]);
  assert.deepEqual(st.priorityValues, [4, 9]);
  // Drawing commands: rect(both) fill(both) line(pri only) rel(both) xcorner(both) plot(both) = 6.
  assert.ok(Math.abs(st.bothChannelsFraction - 5 / 6) < 1e-9);
  assert.ok(Math.abs(st.priorityOnlyFraction - 1 / 6) < 1e-9);
  assert.equal(st.passOrder, "vis pri pri vis");
  assert.equal(st.visualEnables, 2);
  assert.equal(st.priorityEnables, 2);

  const cmp = comparePictureStructure(
    st,
    analyzePictureStructure(compilePictureSource("vis 1\nvis 5\nline 0,0 1,1").bytes),
  );
  assert.equal(cmp.deltas["commands"], 4 - 13);
  assert.equal(cmp.deltas["fillSeeds"], -2);
  assert.ok(Math.abs(cmp.visualColourOverlap - 1 / 3) < 1e-9); // {1,2} vs {1,5}
  assert.equal(cmp.priorityValueOverlap, 0);
});

test("annotatePictureSource groups outline + inner fill and separates a far line", () => {
  const { bytes } = compilePictureSource(
    [
      "vis 1",
      "line 10,10 20,10 20,20 10,20 10,10",
      "vis 4",
      "line 100,100 110,100",
      "vis 2",
      "fill 15,15",
      "end",
    ].join("\n"),
  );
  const annotated = annotatePictureSource(bytes);
  assert.equal(
    annotated,
    [
      "# element 1: lines 4-5, 10-11  bbox x10-20 y10-20  colours 1,2",
      "# element 2: lines 7-8  bbox x100-110 y100-100  colours 4",
      "# --- element 1",
      "vis 1",
      "line 10,10 20,10 20,20 10,20 10,10",
      "# --- element 2",
      "vis 4",
      "line 100,100 110,100",
      "# --- element 1",
      "vis 2",
      "fill 15,15",
      "end",
    ].join("\n") + "\n",
  );
  // Pure comments: recompiles to the identical stream.
  assert.deepEqual(Array.from(compilePictureSource(annotated).bytes), Array.from(bytes));
});

test("annotatePictureSource credits a raw rel continuation with the pixels it draws", () => {
  // 0x08 (dx 0, dy -0) has no signed-delta spelling, so the disassembly breaks
  // the rel there; the renderer still reads 0x08 and 0x11 (+1,+1) as deltas,
  // and the step to 11,11 belongs to the raw line, apart from the rel's dot.
  const bytes = new Uint8Array([0xf0, 1, 0xf7, 10, 10, 0x08, 0x11, 0xff]);
  assert.equal(
    annotatePictureSource(bytes),
    [
      "# element 1: lines 4-5  bbox x10-10 y10-10  colours 1",
      "# element 2: lines 7-7  bbox x11-11 y11-11  colours 1",
      "# --- element 1",
      "vis 1",
      "rel 10,10",
      "# --- element 2",
      "raw 8 17",
      "end",
    ].join("\n") + "\n",
  );
});

test("counts 2.411 pairs and early ignored commands according to the profile", () => {
  assert.equal(analyzePictureStructure(POINTS, { profile: PROFILES["2.411"] }).plots, 2);
  const bytes = new Uint8Array([0xf9, 0xf0, 3, 0xfa, 4, 5, 0xf6, 7, 8, 0xff]);
  const result = analyzePictureStructure(bytes, { profile: PROFILES["2.230"] });
  assert.deepEqual(result.visualColours, [3]);
  assert.equal(result.plots, 0);
});

test("annotates actual 2.411 point bounds and preserves the entire source stream", () => {
  const opts = { profile: PROFILES["2.411"] };
  const source = annotatePictureSource(POINTS, opts);
  assert.match(source, /bbox x11-20 y12-21/);
  assert.deepEqual(compilePictureSource(source, opts).bytes, POINTS);
});

test("annotates the v3 radius-one center row instead of a v2 block", () => {
  const opts = { profile: PROFILES["3.002.149"] };
  const bytes = new Uint8Array([0xf0, 3, 0xf9, 1, 0xfa, 10, 20, 0xff]);
  const source = annotatePictureSource(bytes, opts);
  assert.match(source, /bbox x9-10 y20-20/);
  assert.deepEqual(compilePictureSource(source, opts).bytes, bytes);
});

test("histogram distance and comparison deltas", () => {
  const a = new Array(16).fill(0);
  const b = new Array(16).fill(0);
  a[1] = 1; // all blue
  b[1] = 0.5;
  b[2] = 0.5;
  close(histogramDistance(a, b), 0.5);
  close(histogramDistance(a, a), 0);

  const ref = computePictureMetrics(
    { visual: new Uint8Array([1, 1, 1, 1]), priority: new Uint8Array([4, 4, 5, 5]) },
    { width: 2, height: 2, horizon: 1, commandCount: 10 },
  );
  const cand = computePictureMetrics(
    { visual: new Uint8Array([1, 15, 2, 15]), priority: new Uint8Array([4, 4, 4, 4]) },
    { width: 2, height: 2, horizon: 1, commandCount: 4 },
  );
  const cmp = comparePictureMetrics(ref, cand, {
    reference: { visual: new Uint8Array([1, 1, 1, 1]) },
    candidate: { visual: new Uint8Array([1, 15, 2, 15]) },
  });
  close(cmp.deltas["fillCoverage"]!, 0.5 - 1);
  assert.equal(cmp.deltas["distinctColors"], 2);
  assert.equal(cmp.deltas["commandCount"], -6);
  assert.equal(cmp.deltas["priorityBands"], -1);
  close(cmp.pixelAgreement, 1 / 4);
  // ref histogram: colour1 = 1. cand: 1 -> .25, 15 -> .5, 2 -> .25. TV = (|1-.25| + .5 + .25)/2 = .75
  close(cmp.histogramDistance, 0.75);
});

test("cheap image scores distinguish clean flat EGA shapes from off-palette speckles", () => {
  const flat = new Uint8Array(4 * 4 * 4);
  for (let p = 0; p < 16; p++) flat.set([170, 0, 0, 255], p * 4);
  const clean = scoreImageStyle(4, 4, flat);
  assert.equal(clean.egaDistance, 0);
  assert.equal(clean.flatRegions, 1);
  assert.equal(clean.traceCleanliness, 1);
  flat.set([0, 0, 150, 255], 5 * 4);
  const noisy = scoreImageStyle(4, 4, flat);
  assert.ok(noisy.egaDistance > 0);
  assert.equal(noisy.flatRegions, 2);
  assert.ok(noisy.traceCleanliness < clean.traceCleanliness);
});

for (const { alias, hash } of PICTURE_FIXTURES) {
  test(
    `${alias}: annotated first-room picture recompiles byte-identically`,
    { skip: fixtureSkip(hash) },
    () => {
      const { container } = loadGame(hash);
      const num = alias === "kq3" ? 7 : 1;
      const bytes = container.getResource("picture", num)!;
      const annotated = annotatePictureSource(bytes);
      assert.ok((annotated.match(/^# element \d+:/gm) ?? []).length >= 5);
      assert.deepEqual(
        Array.from(compilePictureSource(annotated, { lenient: true }).bytes),
        Array.from(bytes),
      );
    },
  );
}
