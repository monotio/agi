import { test } from "node:test";
import assert from "node:assert/strict";
import {
  imageStylePrompt,
  SIERRA_IMAGE_STYLE,
  snapImageToEga,
} from "../src/creative/imageStyle.ts";
test("PICTURE and VIEW prompts wrap intent in their Sierra EGA instructions", () => {
  assert.equal(
    imageStylePrompt("picture", "A forest"),
    `${SIERRA_IMAGE_STYLE.picture}\n\nDraw this: A forest`,
  );
  assert.equal(imageStylePrompt("view", "A fox", false), "A fox");
  assert.match(SIERRA_IMAGE_STYLE.view, /VIEW cel.*transparent/);
});
test("tracing snaps colours to EGA while preserving the original and transparency", () => {
  const original = Uint8Array.of(255, 0, 0, 255, 13, 27, 39, 0);
  assert.deepEqual(snapImageToEga(original), Uint8Array.of(170, 0, 0, 255, 13, 27, 39, 0));
  assert.deepEqual(original, Uint8Array.of(255, 0, 0, 255, 13, 27, 39, 0));
});
