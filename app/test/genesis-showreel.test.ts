import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePictureSource } from "../../src/picture/source.ts";
import { renderPicture } from "../../src/picture/renderer.ts";
import { createPictureSurface } from "../../src/types.ts";
import {
  applyGenesisShowreelEvent,
  createGenesisShowreelState,
  extractLogicSnippet,
  formatGenesisToolLabel,
} from "../src/authoring/genesisShowreel.ts";
import {
  buildAmbientEgaStrokes,
  buildPictureDrawTape,
} from "../src/authoring/genesisShowreelTape.ts";

const SAMPLE_PIC_SOURCE = [
  "vis 1",
  "rect 0,0 159,99",
  "fill 10,10",
  "vis 2",
  "rect 0,100 159,167",
  "fill 10,120",
  "vis off",
  "pri 12",
  "rect 60,80 90,140",
  "fill 70,110",
  "end",
].join("\n");

test("renderPicture onVisualWrite traces strokes and fills without altering rendered bytes", () => {
  const payload = compilePictureSource(SAMPLE_PIC_SOURCE).bytes;
  const baseline = createPictureSurface();
  renderPicture(payload, baseline);

  const traced = createPictureSurface();
  let strokes = 0;
  let fills = 0;
  renderPicture(payload, traced, {
    onVisualWrite(_index, _color, kind) {
      if (kind === "stroke") strokes += 1;
      else fills += 1;
    },
  });

  assert.deepEqual(traced.visual, baseline.visual);
  assert.deepEqual(traced.priority, baseline.priority);
  assert.ok(strokes > 200, "expected vector outline strokes");
  assert.ok(fills > 10000, "expected large flood-fill regions");
});

test("buildPictureDrawTape records exact finalVisual, stroke/fill split, priority flag and slow durations", () => {
  const payload = compilePictureSource(SAMPLE_PIC_SOURCE).bytes;
  const expected = createPictureSurface();
  renderPicture(payload, expected);

  const tape = buildPictureDrawTape(payload);
  assert.deepEqual(tape.finalVisual, expected.visual);
  assert.deepEqual(tape.finalPriority, expected.priority);
  assert.equal(tape.hasPriority, true);
  assert.ok(tape.strokeCount > 0);
  assert.ok(tape.fillCount > 0);
  assert.equal(tape.indices.length, tape.strokeCount + tape.fillCount);
  assert.ok(tape.strokeDurationMs >= 1800 && tape.strokeDurationMs <= 3400);
  assert.ok(tape.fillDurationMs >= 1500 && tape.fillDurationMs <= 2800);
  assert.ok(buildAmbientEgaStrokes().length >= 10);
});

test("applyGenesisShowreelEvent tracks room stages, caps previews, wraps binaries and formats labels", () => {
  const state = createGenesisShowreelState();
  const wrapped = new Set<object>();
  const wrap = <T extends object>(value: T): T => {
    wrapped.add(value);
    return value;
  };

  applyGenesisShowreelEvent(state, {
    kind: "plan",
    rooms: [
      { num: 2, title: "Synth Vault", description: "Bass hall" },
      { num: 1, title: "Neon Plaza", description: "Opening square" },
    ],
  });
  assert.deepEqual(
    state.rooms.map((r) => [r.num, r.title, r.stage]),
    [
      [1, "Neon Plaza", "planned"],
      [2, "Synth Vault", "planned"],
    ],
  );

  const picBytes = new Uint8Array([0xff]);
  applyGenesisShowreelEvent(
    state,
    { kind: "picture", num: 1, payload: picBytes, source: "generated" },
    wrap,
  );
  assert.equal(wrapped.has(picBytes), true);
  assert.equal(state.rooms[0]!.stage, "picture");
  assert.equal(state.pictures[0]!.title, "Neon Plaza");
  assert.equal(state.counts.pictures, 1);

  applyGenesisShowreelEvent(state, {
    kind: "logic",
    num: 1,
    source: [
      "// room 1",
      '#message 1 "Welcome to Neon Plaza."',
      "if (isset(new_room)) {",
      "  draw.pic(v40);",
      "  animate.obj(o0);",
      "}",
      "return;",
    ].join("\n"),
  });
  assert.equal(state.rooms[0]!.stage, "logic");
  assert.ok(state.latestLogic && state.latestLogic.lines.length >= 4);
  assert.equal(extractLogicSnippet("// comment\n\nreturn;\n").length, 1);

  applyGenesisShowreelEvent(state, { kind: "test", room: 1, passed: 2, total: 2 });
  assert.equal(state.rooms[0]!.stage, "tested");
  assert.equal(state.counts.testsPassed, 2);
  assert.equal(state.counts.testsTotal, 2);

  // Verify bounded preview caps
  for (let i = 0; i < 15; i++) {
    applyGenesisShowreelEvent(state, { kind: "view", num: i, payload: new Uint8Array([i]) }, wrap);
  }
  assert.equal(state.views.length, 8);
  assert.equal(state.counts.views, 15);

  assert.equal(formatGenesisToolLabel("generate_picture_art", { room: 1 }), "Painting Room 1…");
  assert.equal(formatGenesisToolLabel("write_objects"), "Adding inventory objects…");
  assert.equal(formatGenesisToolLabel("write_music", { num: 2 }), "Composing SOUND 2…");
});
