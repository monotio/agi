import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dragExceedsThreshold,
  drawnSoundGridInterval,
  moveSoundGridNote,
  resizeSoundGridNote,
  soundGridCommittedData,
  soundGridDrawAnchor,
  soundGridHitZone,
} from "../src/studio/sound/soundGridGesture.ts";

test("note hit zones give the body a grab target and the right edge a resize target", () => {
  assert.equal(soundGridHitZone({ x: 169, left: 100, right: 178 }), "body");
  assert.equal(soundGridHitZone({ x: 170, left: 100, right: 178 }), "resize");
  assert.equal(soundGridHitZone({ x: 178, left: 100, right: 178 }), undefined);
  assert.equal(soundGridHitZone({ x: 101, left: 100, right: 104 }), "body");
  assert.equal(soundGridHitZone({ x: 102, left: 100, right: 104 }), "resize");
  // Very narrow notes (< 4 px, such as a 1-tick note) keep a usable body zone.
  assert.equal(soundGridHitZone({ x: 273, left: 273, right: 274 }), "body");
  assert.equal(soundGridHitZone({ x: 273.5, left: 273, right: 274 }), "body");
  assert.equal(soundGridHitZone({ x: 275.5, left: 273, right: 276 }), "body");
});

test("a drag begins after three pixels in either direction, including vertical pitch movement", () => {
  const origin = { originX: 100, originY: 100 };
  assert.equal(dragExceedsThreshold({ ...origin, x: 103, y: 100 }), false);
  assert.equal(dragExceedsThreshold({ ...origin, x: 104, y: 100 }), true);
  assert.equal(dragExceedsThreshold({ ...origin, x: 100, y: 103 }), false);
  assert.equal(dragExceedsThreshold({ ...origin, x: 100, y: 104 }), true);
});

test("vertical and horizontal note-body drags move the note and preserve its duration", () => {
  const note = { start: 120, end: 180, row: 12 };
  const vertical = moveSoundGridNote({
    note,
    grabOffsetTicks: 10,
    pointerTick: 130,
    pointerRow: 9,
    stepTicks: 15,
    bypassSnap: false,
    minRow: 0,
    maxRow: 35,
  });
  assert.deepEqual(vertical, { start: 120, end: 180, row: 9 });

  const horizontal = moveSoundGridNote({
    note,
    grabOffsetTicks: 10,
    pointerTick: 160,
    pointerRow: 12,
    stepTicks: 15,
    bypassSnap: false,
    minRow: 0,
    maxRow: 35,
  });
  assert.deepEqual(horizontal, { start: 150, end: 210, row: 12 });
  assert.equal(horizontal.end - horizontal.start, note.end - note.start);
});

test("right-edge drags resize from the fixed start and Alt bypasses snap", () => {
  assert.deepEqual(
    resizeSoundGridNote({ start: 120, pointerTick: 172, stepTicks: 15, bypassSnap: false }),
    { start: 120, end: 165, durationTicks: 45 },
  );
  assert.deepEqual(
    resizeSoundGridNote({ start: 120, pointerTick: 172.6, stepTicks: 15, bypassSnap: true }),
    { start: 120, end: 173, durationTicks: 53 },
  );
});

test("horizontal note moves keep the event's exact divisor", () => {
  const original = { kind: "tone", divisor: 227, attenuation: 6 } as const;
  const canonical = { kind: "tone", divisor: 226, attenuation: 6 } as const;
  assert.deepEqual(
    soundGridCommittedData({ original, replacement: canonical, rowChanged: false }),
    original,
  );
  assert.deepEqual(
    soundGridCommittedData({ original, replacement: canonical, rowChanged: true }),
    canonical,
  );
});

test("Alt starts a drawn note at the pointed tick", () => {
  assert.equal(soundGridDrawAnchor({ pointerTick: 362.3, stepStart: 360, bypassSnap: false }), 360);
  assert.equal(soundGridDrawAnchor({ pointerTick: 362.3, stepStart: 360, bypassSnap: true }), 362);
});

test("Alt bypasses snap for fine note placement and drawn lengths", () => {
  const moved = moveSoundGridNote({
    note: { start: 120, end: 180, row: 12 },
    grabOffsetTicks: 10,
    pointerTick: 157.3,
    pointerRow: 12,
    stepTicks: 15,
    bypassSnap: true,
    minRow: 0,
    maxRow: 35,
  });
  assert.deepEqual(moved, { start: 147, end: 207, row: 12 });
  assert.deepEqual(
    drawnSoundGridInterval({
      anchorStart: 120,
      pointerTick: 172.6,
      stepTicks: 15,
      bypassSnap: true,
    }),
    { start: 120, end: 173 },
  );
  assert.deepEqual(
    drawnSoundGridInterval({
      anchorStart: 120,
      pointerTick: 172.6,
      stepTicks: 15,
      bypassSnap: false,
    }),
    { start: 120, end: 180 },
  );
});
