import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { templateThumbnailPng } from "./home-thumbnail-fixture.ts";
import { decodePng } from "../../scripts/png.ts";

for (const kind of ["starter", "boilerplate"] as const) {
  test(`${kind} thumbnail cache matches real template output`, () => {
    const rendered = templateThumbnailPng(kind);
    const cached = readFileSync(new URL(`../src/home/${kind}-thumbnail.png`, import.meta.url));
    // Compression can change across Node/zlib builds; the cache contract is its pixels.
    assert.deepEqual(
      decodePng(cached),
      decodePng(rendered),
      "regenerate the offline thumbnail when its template changes",
    );
  });
}

test("the Create with AI card shows the opening room of a stored AI-made game", () => {
  const frame = decodePng(
    readFileSync(
      new URL(
        "../../evals/benchmarks/genesis/1.0.0/runs/anthropic-claude-opus-5-5-lean-high--knights-trial--r1.first-frame.png",
        import.meta.url,
      ),
    ),
  );
  const card = decodePng(readFileSync(new URL("../src/home/ai-thumbnail.png", import.meta.url)));
  assert.deepEqual([card.width, card.height], [320, 168]);
  // The picture alone: the frame's status line above it and its text rows below are left out.
  assert.deepEqual(card.rgba, frame.rgba.slice(8 * 320 * 4, 176 * 320 * 4));
});
