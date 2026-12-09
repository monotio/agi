import { test } from "node:test";
import assert from "node:assert/strict";
import { SCREEN_HEIGHT as H, SCREEN_WIDTH as W } from "../src/types.ts";
import { DEFAULT_V2_PROFILE } from "../src/runtime/profile.ts";
import { renderPicture } from "../src/picture/renderer.ts";
import {
  agiPriorityBandForBaseY,
  derivePriorityFromDepth,
  despecklePlane,
  downsampleDepthToLuma,
  downsampleRgbaToEga,
  vectorizePicturePlanes,
} from "../src/picture/vectorize.ts";

function render(bytes: Uint8Array) {
  const surface = {
    visual: new Uint8Array(W * H).fill(15),
    priority: new Uint8Array(W * H).fill(4),
    reset() {
      this.visual.fill(15);
      this.priority.fill(4);
    },
  };
  renderPicture(bytes, surface, { profile: DEFAULT_V2_PROFILE });
  return surface;
}

test("agiPriorityBandForBaseY matches Sierra AGI 12-row priority bands", () => {
  assert.equal(agiPriorityBandForBaseY(0), 4);
  assert.equal(agiPriorityBandForBaseY(47), 4);
  assert.equal(agiPriorityBandForBaseY(48), 5);
  assert.equal(agiPriorityBandForBaseY(59), 5);
  assert.equal(agiPriorityBandForBaseY(60), 6);
  assert.equal(agiPriorityBandForBaseY(108), 10);
  assert.equal(agiPriorityBandForBaseY(156), 14);
  assert.equal(agiPriorityBandForBaseY(167), 14);
});

test("vectorizePicturePlanes reproduces visual and priority planes with zero pixel diff, including holes and dx=-7 runs", () => {
  const visual = new Uint8Array(W * H).fill(1); // blue sky
  const priority = new Uint8Array(W * H).fill(4);

  // Green ground across lower half
  for (let y = 90; y < H; y++) for (let x = 0; x < W; x++) visual[y * W + x] = 2;

  // Gray building with a white hole (15) and yellow window (14) + concave cutout
  for (let y = 40; y < 110; y++) {
    for (let x = 30; x < 90; x++) {
      visual[y * W + x] = 7;
      priority[y * W + x] = 10;
    }
  }
  for (let y = 55; y < 75; y++) for (let x = 42; x < 58; x++) visual[y * W + x] = 14;
  for (let y = 55; y < 75; y++) for (let x = 66; x < 80; x++) visual[y * W + x] = 15; // white hole
  // 7-pixel-wide horizontal left-going stroke to exercise Sierra's rel dx=-7 (0xF0 opcode) guard!
  for (let x = 100; x < 108; x++) visual[30 * W + x] = 0;
  // Diagonal 7-pixel stripe going up-left (-7, -7)
  for (let k = 0; k < 8; k++) visual[(28 - k) * W + (130 - k)] = 12;
  // Control wall at base of building
  for (let x = 30; x < 90; x++) priority[109 * W + x] = 0;

  const result = vectorizePicturePlanes(visual, priority, {
    profile: DEFAULT_V2_PROFILE,
    minArea: 1,
  });
  assert.ok(result.bytes.length < 4000, `expected compact PIC, got ${result.bytes.length} B`);
  assert.doesNotMatch(result.source, /\brel\s+\d+,\d+(?:\s+-?\d+,-?\d+)*\s+-7,-?\d+/);

  const rendered = render(result.bytes);
  let visDiff = 0;
  let priDiff = 0;
  for (let i = 0; i < W * H; i++) {
    if (rendered.visual[i] !== visual[i]) visDiff++;
    if (rendered.priority[i] !== priority[i]) priDiff++;
  }
  assert.equal(visDiff, 0, "visual plane must roundtrip pixel-for-pixel");
  assert.equal(priDiff, 0, "priority plane must roundtrip pixel-for-pixel");
});

test("derivePriorityFromDepth extracts standing 3D occluders and base walls without horizontal floor bleed", () => {
  const depth = new Uint8Array(W * H);
  // Sky y=0..69 -> 0; linear walkable floor y=70..167 -> 50..210
  for (let y = 70; y < H; y++) {
    const d = Math.round(50 + ((y - 70) / (H - 1 - 70)) * 160);
    for (let x = 0; x < W; x++) depth[y * W + x] = d;
  }
  // Far occluder: cottage standing at baseY=105 (depth matching floor at y=105 -> ~107), x=20..55, y=35..105
  const houseDepth = depth[105 * W + 10]!;
  for (let y = 35; y <= 105; y++) for (let x = 20; x <= 55; x++) depth[y * W + x] = houseDepth;

  // Near occluder: tree standing at baseY=145 (depth matching floor at y=145 -> ~172), x=100..135, y=15..145
  const treeDepth = depth[145 * W + 10]!;
  for (let y = 15; y <= 145; y++) for (let x = 100; x <= 135; x++) depth[y * W + x] = treeDepth;

  const { priority, occluders } = derivePriorityFromDepth(depth);
  assert.equal(occluders.length, 2);
  const [house, tree] = occluders;
  assert.equal(house!.priority, agiPriorityBandForBaseY(105));
  assert.equal(tree!.priority, agiPriorityBandForBaseY(145));
  assert.ok(tree!.priority > house!.priority, "nearer tree must stand in front of farther house");

  // Inside tree canopy (high up at y=30, x=118) gets tree's high priority band!
  assert.equal(priority[30 * W + 118], tree!.priority);
  // Open walkable floor at y=145 far to the left of the tree (x=10) stays walkable pri 4 (no horizontal bleed!)
  assert.equal(priority[145 * W + 10], 4);
  // Base of tree and horizon carry pri 0 control walls
  assert.equal(priority[145 * W + 118], 0);
  assert.equal(priority[70 * W + 80], 0);
});

test("downsampleRgbaToEga, downsampleDepthToLuma and despecklePlane produce valid 160x168 planes", () => {
  const rgba = new Uint8Array(320 * 168 * 4);
  for (let y = 0; y < 168; y++) {
    for (let x = 0; x < 320; x++) {
      const off = (y * 320 + x) * 4;
      rgba.set(y < 84 ? [0, 0, 170, 255] : [0, 170, 0, 255], off);
    }
  }
  const ega = downsampleRgbaToEga(320, 168, rgba);
  assert.equal(ega[10 * W + 10], 1); // blue
  assert.equal(ega[120 * W + 10], 2); // green
  const luma = downsampleDepthToLuma(320, 168, rgba);
  assert.equal(luma.length, W * H);
  assert.ok(luma[120 * W + 10]! > luma[10 * W + 10]!);

  // Inject 1-pixel red speckle into green floor and verify despeckle removes it
  ega[120 * W + 50] = 4;
  const cleaned = despecklePlane(ega, 4);
  assert.equal(cleaned[120 * W + 50], 2);
});

test("vectorizePicturePlanes enforces maxBytes cleanly on uncompressible noise", () => {
  const noisy = new Uint8Array(W * H);
  for (let i = 0; i < noisy.length; i++) noisy[i] = i % 15;
  assert.throws(
    () => vectorizePicturePlanes(noisy, undefined, { maxBytes: 500, targetBytes: 400 }),
    /over the 500-byte limit/,
  );
});
