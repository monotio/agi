import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computed, effectScope, nextTick, ref } from "vue";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { parsePictureDocument } from "../../src/studio/pictureDocument.ts";
import { compilePictureSource } from "../../src/picture/source.ts";
import { testRevision } from "./identity.ts";
import type { PanePress } from "../src/studio/StudioCanvas.vue";
import { NO_UNLOCKS, type LensUnlocks } from "../src/studio/studioLocks.ts";
import {
  clickPath,
  defaultValues,
  dropLastPoint,
  extendStroke,
  finishPath,
  insertionPoint,
  newItemNames,
  pipetteValues,
  rectFrom,
  resolvePriority,
  startStroke,
  TOOL_KEYS,
  TOOL_SHORTCUTS,
  type PathDraft,
} from "../src/studio/studioTools.ts";
import type { StudioLens } from "../src/studio/studioView.ts";
import { useStudioDocument } from "../src/studio/useStudioDocument.ts";
import { useStudioDraft, type DraftOutcome } from "../src/studio/useStudioDraft.ts";
import { useStudioInput } from "../src/studio/useStudioInput.ts";
import { useStudioTools } from "../src/studio/useStudioTools.ts";

const p = (x: number, y: number) => ({ x, y });

describe("tool shortcuts", () => {
  it("gives every tool its own letter, so the rail's label and the key agree", () => {
    const letters = Object.values(TOOL_SHORTCUTS);
    assert.ok(letters.every((letter) => /^[A-Z]$/.test(letter)));
    assert.equal(new Set(letters).size, letters.length, "two tools share a letter");
    assert.equal(Object.keys(TOOL_KEYS).length, letters.length);
    assert.equal(TOOL_KEYS["v"], "select");
    assert.equal(TOOL_KEYS["g"], "probe");
  });
});

describe("tool state machines", () => {
  it("clicks out a line: repeated clicks add nothing, two points finish it, Backspace drops one", () => {
    let line: PathDraft = { tool: "line", points: [] };
    line = clickPath(line, p(10, 10)).draft;
    assert.equal(finishPath(line), null, "one point is not a line yet");
    // A double-click's second press lands on the last point: nothing is added.
    line = clickPath(line, p(10, 10)).draft;
    assert.deepEqual(line.points, [p(10, 10)]);
    line = clickPath(line, p(40, 10)).draft;
    line = clickPath(line, p(40, 30)).draft;
    assert.deepEqual(finishPath(line), [p(10, 10), p(40, 10), p(40, 30)]);
    // A line never closes, even on its first point.
    const back = clickPath(line, p(10, 10));
    assert.equal(back.closed, false);
    assert.equal(back.draft.points.length, 4);
    assert.deepEqual(dropLastPoint(line).points, [p(10, 10), p(40, 10)]);
  });

  it("closes a polygon on its first point only once it has three", () => {
    let polygon: PathDraft = { tool: "polygon", points: [] };
    for (const point of [p(10, 10), p(40, 10)]) polygon = clickPath(polygon, point).draft;
    const early = clickPath(polygon, p(10, 10));
    assert.equal(early.closed, false);
    assert.equal(finishPath(polygon), null, "two points are not a polygon");
    polygon = clickPath(polygon, p(25, 30)).draft;
    const close = clickPath(polygon, p(10, 10));
    assert.equal(close.closed, true);
    assert.deepEqual(close.draft.points, [p(10, 10), p(40, 10), p(25, 30)], "no repeat of 10,10");
    assert.deepEqual(finishPath(close.draft), close.draft.points);
  });

  it("drags a rect with ordered, clamped corners; Shift makes it square on screen", () => {
    assert.deepEqual(rectFrom(p(30, 40), p(10, 20), false), { x1: 10, y1: 20, x2: 30, y2: 40 });
    assert.deepEqual(rectFrom(p(150, 160), p(170, 200), false), {
      x1: 150,
      y1: 160,
      x2: 159,
      y2: 167,
    });
    // 2:1 pixels: 10 columns span as much screen as 20 rows.
    assert.deepEqual(rectFrom(p(20, 20), p(30, 25), true), { x1: 20, y1: 20, x2: 30, y2: 40 });
    assert.deepEqual(rectFrom(p(50, 50), p(48, 20), true), { x1: 35, y1: 20, x2: 50, y2: 50 });
  });

  it("keeps one brush point per logical pixel and fills the gaps of a fast drag", () => {
    const stroke = startStroke(p(10, 10));
    assert.equal(extendStroke(stroke, p(13, 10)), true);
    assert.deepEqual(stroke.points, [p(10, 10), p(11, 10), p(12, 10), p(13, 10)]);
    // Back over the same pixels: nothing new.
    assert.equal(extendStroke(stroke, p(10, 10)), false);
    assert.equal(stroke.points.length, 4);
    assert.equal(extendStroke(stroke, p(10, 12)), true);
    assert.deepEqual(stroke.points.slice(4), [p(10, 11), p(10, 12)]);
    // Off the surface is skipped, not clamped.
    const edge = startStroke(p(159, 0));
    extendStroke(edge, p(162, 0));
    assert.deepEqual(edge.points, [p(159, 0)]);
  });

  it("picks values into the planes the lens leaves open", () => {
    const picked = { visual: 6, priority: 11 };
    assert.deepEqual(pipetteValues(defaultValues("visual"), picked, "visual", NO_UNLOCKS), {
      visual: 6,
      priority: null,
    });
    assert.deepEqual(pipetteValues(defaultValues("priority"), picked, "priority", NO_UNLOCKS), {
      visual: null,
      priority: 11,
    });
    // The Priority lens picks a control line as readily as a band.
    assert.deepEqual(
      pipetteValues(defaultValues("priority"), { visual: 6, priority: 2 }, "priority", NO_UNLOCKS),
      { visual: null, priority: 2 },
    );
    const open: LensUnlocks = { visual: true, priority: true };
    assert.deepEqual(pipetteValues(defaultValues("priority"), picked, "priority", open), picked);
    assert.deepEqual(pipetteValues(defaultValues("visual"), picked, "visual", open), picked);
  });

  it("follows the band under the cursor in the Priority lens, 10 without one", () => {
    const priority = defaultValues("priority");
    assert.equal(resolvePriority(priority, undefined), 10);
    assert.equal(resolvePriority(priority, 20), 4);
    assert.equal(resolvePriority(priority, 167), 14);
    assert.equal(resolvePriority(defaultValues("visual"), 100), null);
  });

  it("names new items by what they draw, numbered from the first free label", () => {
    const { document } = parsePictureDocument(
      ['# @item rect-1 "Rect 1" art', "vis 1", "rect 1,1 4,4", "# @end", "end"].join("\n"),
    );
    assert.deepEqual(newItemNames(document, "Rect", 4, null), {
      id: "rect-2",
      label: "Rect 2",
      kind: "art",
    });
    assert.deepEqual(newItemNames(document, "Line", null, 0), {
      id: "wall-line-1",
      label: "Wall line 1",
      kind: "walk",
    });
    assert.deepEqual(newItemNames(document, "Polygon", null, 10), {
      id: "priority-polygon-1",
      label: "Priority polygon 1",
      kind: "depth",
    });
    assert.equal(newItemNames(document, "Fill", 2, 9).kind, "mixed");
  });
});

/** A grey wall over a white floor, then a bench outline with its occluder: 8 commands and `end`. */
const SOURCE = [
  '# @item wall "Wall" art', //         1
  "vis 7", //                           2  command 0
  "rect 0,0 159,111", //                3  command 1
  "fill 80,40", //                      4  command 2
  "# @end", //                          5
  '# @item bench "Bench" art', //       6
  "vis 6", //                           7  command 3
  "rect 44,92 116,104", //              8  command 4
  "# @end", //                          9
  '# @item occ "Occluder" depth', //    10
  "vis off", //                         11 command 5
  "pri 10", //                          12 command 6
  "rect 40,90 119,105", //              13 command 7
  "# @end", //                          14
  "end", //                             15 end
].join("\n");

describe("insertionPoint", () => {
  const { document } = parsePictureDocument(SOURCE);
  const { spans } = compilePictureSource(SOURCE);
  const commands = spans.length - 1;

  it("inserts before the next command, before `end` at the end", () => {
    assert.deepEqual(insertionPoint(document, spans, commands, commands), {
      atLine: 15,
      index: 8,
    });
    assert.deepEqual(insertionPoint(document, spans, commands, 0), { atLine: 1, index: 0 });
    // At an item's first command: before its @item.
    assert.deepEqual(insertionPoint(document, spans, commands, 3), { atLine: 6, index: 3 });
  });

  it("never splits an item: inside one it goes after the item", () => {
    assert.deepEqual(insertionPoint(document, spans, commands, 4), { atLine: 10, index: 5 });
    assert.deepEqual(insertionPoint(document, spans, commands, 6), { atLine: 15, index: 8 });
  });
});

function setup(lens: StudioLens, source = SOURCE) {
  const lensRef = ref(lens);
  const unlocks = ref<LensUnlocks>(NO_UNLOCKS);
  const draft = useStudioDraft({
    base: { source, revision: testRevision("tools") },
    profile: DEFAULT_V2_PROFILE,
    lens: lensRef,
    unlocks,
  });
  const doc = useStudioDocument(() => ({
    source: draft.source.value,
    trusted: true,
    profile: DEFAULT_V2_PROFILE,
  }));
  const selectedId = ref<string>();
  const reports: DraftOutcome[] = [];
  const frames: (() => void)[] = [];
  const tools = useStudioTools({
    draft,
    doc,
    lens: lensRef,
    unlocks,
    selectedId,
    surface: () => doc.surface.value,
    report: (outcome) => reports.push(outcome),
    say: () => {},
    frozen: () => false,
    stage: () => null,
    frame: (callback) => frames.push(callback),
    cancelFrame: () => {},
  });
  const flush = () => frames.splice(0).forEach((callback) => callback());
  const press = (x: number, y: number, shiftKey = false): PanePress => ({
    event: { shiftKey, clientX: 0, clientY: 0 } as PointerEvent,
    cell: p(x, y),
    handle: undefined,
  });
  return { draft, doc, tools, selectedId, reports, flush, press, lens: lensRef };
}

const at = (x: number, y: number) => y * 160 + x;

describe("useStudioTools", () => {
  it("knows the selected shape for the work of the tool in hand", () => {
    const { tools, selectedId, press, draft } = setup("visual");
    const other = draft.document.value.items[0]!.id;
    selectedId.value = other;
    tools.setTool("line");
    assert.equal(tools.drew(), false, "it was selected before the tool was taken up");
    tools.press(press(40, 110));
    tools.press(press(60, 120));
    tools.finish();
    assert.equal(selectedId.value, "line-1");
    assert.equal(tools.drew(), true);
    tools.setTool("fill");
    assert.equal(tools.drew(), false, "a line is no fill");
    tools.setTool("line");
    assert.equal(tools.drew(), true);
    selectedId.value = other;
    assert.equal(tools.drew(), false);
  });

  it("draws a filled rect in the Visual lens as one undo step that leaves priority alone", () => {
    const { draft, tools, selectedId, flush, press } = setup("visual");
    const before = draft.compiled.value;
    tools.setTool("rect");
    tools.filled.value = true;
    tools.setValues({ visual: 4 });
    tools.press(press(10, 120));
    tools.drag(press(12, 122));
    tools.drag(press(20, 130));
    flush();
    assert.equal(draft.gesturing.value, true);
    assert.ok(draft.preview.value, "the drag previews the real pixels");
    tools.release(press(20, 130));
    assert.equal(draft.history.value.past.length, 1, "one undo step");
    assert.equal(selectedId.value, "rect-1");
    const item = draft.document.value.items.find((i) => i.id === "rect-1");
    assert.deepEqual([item?.label, item?.kind], ["Rect 1", "art"]);
    const after = draft.compiled.value;
    assert.deepEqual(after.priority, before.priority);
    assert.equal(after.visual[at(15, 125)], 4);
    assert.equal(after.visual[at(20, 130)], 4);
    assert.equal(after.visual[at(21, 125)], before.visual[at(21, 125)]);
    assert.equal(draft.undo(), true);
    assert.equal(draft.source.value, SOURCE);
  });

  it("clicks out a Wall line in the Priority lens that never touches art", () => {
    const { draft, tools, flush, press } = setup("priority");
    const before = draft.compiled.value;
    tools.setValues({ priority: 0 });
    tools.setTool("line");
    tools.press(press(10, 140));
    tools.press(press(60, 140));
    flush();
    assert.equal(draft.gesturing.value, true);
    tools.press(press(60, 140)); // Clicking the last point finishes the line.
    assert.equal(tools.path.value, null);
    assert.equal(draft.gesturing.value, false);
    assert.equal(draft.history.value.past.length, 1);
    const item = draft.document.value.items.at(-1)!;
    assert.deepEqual([item.label, item.kind], ["Wall line 1", "walk"]);
    const after = draft.compiled.value;
    assert.deepEqual(after.visual, before.visual, "art is byte for byte the same");
    for (let x = 10; x <= 60; x++) assert.equal(after.priority[at(x, 140)], 0);
    assert.equal(after.priority[at(10, 141)], before.priority[at(10, 141)]);
  });

  it("draws a Priority rect on the priority plane only", () => {
    const { draft, tools, press } = setup("priority");
    const before = draft.compiled.value;
    tools.setTool("rect");
    tools.filled.value = true;
    tools.press(press(10, 150));
    tools.drag(press(30, 160));
    tools.release(press(30, 160));
    const after = draft.compiled.value;
    assert.deepEqual(after.visual, before.visual);
    // The band under the cursor at row 160 is 14.
    assert.equal(after.priority[at(20, 155)], 14);
    assert.equal(draft.document.value.items.at(-1)!.label, "Priority rect 1");
  });

  it("recolours the painter on a painted spot; a locked painter explains; a white seed fills", async () => {
    const { draft, doc, tools, press } = setup("visual");
    tools.setTool("fill");
    tools.setValues({ visual: 2 });
    tools.press(press(80, 50));
    // The grey wall's painter is `fill 80,40` under `vis 7`: the bucket
    // recolours it by setting green before that step.
    assert.match(draft.source.value, /vis 2\nfill 80,40/);
    assert.equal(tools.fillWhy.value, null);
    assert.equal(draft.compiled.value.visual[at(80, 50)], 2);
    assert.equal(draft.history.value.past.length, 1);

    // A locked wall's painter cannot be recoloured: the bucket explains.
    const locked = setup(
      "visual",
      SOURCE.replace('item wall "Wall" art', 'item wall "Wall" art locked'),
    );
    locked.tools.setTool("fill");
    locked.tools.setValues({ visual: 2 });
    locked.tools.press(locked.press(80, 50));
    assert.equal(locked.tools.fillWhy.value?.value, 7);
    assert.equal(locked.tools.fillWhy.value?.plane, "visual");
    assert.equal(locked.tools.fillWhy.value?.line, 4);
    // The reason held where the scrubber stood: moving it lets go of the reason.
    locked.doc.playhead.value = 0;
    await nextTick();
    assert.equal(locked.tools.fillWhy.value, null);
    locked.doc.playhead.value = doc.total.value;
    locked.tools.press(locked.press(80, 50));
    assert.equal((locked.tools.fillWhy.value as { value: number } | null)?.value, 7);
    // A white spot still seeds a fill.
    locked.tools.press(locked.press(80, 140));
    assert.equal(locked.tools.fillWhy.value, null);
    assert.equal(locked.draft.compiled.value.visual[at(80, 140)], 2);
    assert.equal(locked.draft.history.value.past.length, 1);
  });

  it("previews a fill's flood with a trial edit that changes nothing", () => {
    const { draft, tools, flush } = setup("visual");
    tools.setTool("fill");
    tools.hover(p(80, 140));
    flush();
    const flood = tools.fillPreview.value!;
    assert.equal(flood[at(80, 140)], 1);
    assert.equal(flood[at(80, 50)], 0);
    assert.equal(draft.source.value, SOURCE);
    tools.hover(p(80, 50));
    flush();
    assert.equal(tools.fillPreview.value, null, "a grey seed floods nothing");
  });

  it("draws an open path on to the cursor with the picture's own pixels; only clicks commit", () => {
    const { draft, tools, reports, flush, press } = setup("visual");
    tools.setValues({ visual: 4 });
    tools.setTool("line");
    tools.press(press(10, 120));
    flush();
    tools.hover(p(40, 120));
    flush();
    const reaching = draft.preview.value!.compiled;
    for (let x = 10; x <= 40; x++) assert.equal(reaching.visual[at(x, 120)], 4);
    assert.equal(reaching.visual[at(41, 120)], 15);
    assert.equal(draft.source.value, SOURCE, "the cursor commits nothing");
    tools.hover(undefined);
    flush();
    assert.equal(draft.preview.value, null, "one point and no cursor: nothing drawn yet");
    tools.hover(p(30, 140));
    flush();
    assert.equal(draft.preview.value!.compiled.visual[at(30, 140)], 4);
    assert.equal(draft.preview.value!.compiled.visual[at(40, 120)], 15, "the segment follows");

    // A polygon's next edge that would cross shows the path as clicked, and says nothing.
    tools.setTool("polygon");
    for (const [x, y] of [
      [10, 120],
      [40, 140],
      [40, 120],
    ] as const)
      tools.press(press(x, y));
    flush();
    const clicked = draft.preview.value!.compiled;
    const said = reports.length;
    tools.hover(p(10, 130));
    flush();
    assert.equal(reports.length, said, "a crossing cursor raises no refusal");
    assert.deepEqual(draft.preview.value!.compiled.visual, clicked.visual);
    tools.hover(p(25, 115));
    flush();
    assert.equal(draft.preview.value!.compiled.visual[at(25, 115)], 4);
    assert.equal(tools.finish(), true);
    assert.equal(draft.document.value.items.at(-1)!.label, "Polygon 1");
    const outline = draft.source.value.split("\n").find((line) => line.startsWith("polygon"));
    assert.ok(outline && !outline.includes("25,115"), "the cursor's point is not part of it");
  });

  it("refuses a self-intersecting polygon and keeps its points to fix", () => {
    const { draft, tools, reports, press } = setup("visual");
    tools.setTool("polygon");
    for (const [x, y] of [
      [10, 120],
      [40, 140],
      [40, 120],
      [10, 130],
    ] as const)
      tools.press(press(x, y));
    assert.equal(tools.finish(), true);
    const refusal = reports.at(-1);
    assert.equal(refusal?.ok, false);
    assert.ok(refusal && !refusal.ok);
    assert.equal(
      refusal.refusal.message,
      "These edges cross. Remove the last point or start again.",
    );
    assert.match(refusal.refusal.detail ?? "", /self-intersects/);
    assert.equal(draft.source.value, SOURCE);
    assert.equal(tools.path.value?.points.length, 4);
    // Backspace drops the crossing point; the first point closes the triangle.
    assert.equal(tools.backspace(), true);
    tools.press(press(10, 120));
    assert.equal(tools.path.value, null);
    assert.equal(draft.document.value.items.at(-1)!.label, "Polygon 1");
  });

  it("inserts at a mid playhead, at that draw-order position, and later commands still draw over it", async () => {
    const { draft, doc, tools, press, selectedId } = setup("visual");
    doc.playhead.value = 3;
    tools.setTool("rect");
    tools.filled.value = true;
    tools.setValues({ visual: 1 });
    tools.press(press(50, 90));
    tools.drag(press(60, 100));
    tools.release(press(60, 100));
    assert.deepEqual(
      draft.document.value.items.map((item) => item.id),
      ["wall", "rect-1", "bench", "occ"],
    );
    assert.equal(selectedId.value, "rect-1");
    // The bench outline (colour 6) drawn later still shows over it.
    assert.equal(draft.compiled.value.visual[at(55, 92)], 6);
    assert.equal(draft.compiled.value.visual[at(55, 97)], 1);
    // The playhead stays just after the new item: the next insert follows it.
    await nextTick();
    const rect = draft.document.value.items[1]!;
    const commandsUpTo = draft.compiled.value.spans.filter((s) => s.line < rect.closeLine).length;
    assert.equal(doc.playhead.value, commandsUpTo);
  });

  it("insert here before Bench writes the new line's bytes between Wall and Bench", () => {
    const { draft, doc, tools, press } = setup("visual");
    // "insert here" on Bench stands the marker at Bench's first step.
    const bench = doc.model.value.rows.find((row) => row.id === "bench")!;
    doc.playhead.value = bench.entries[0]!;
    assert.equal(doc.playhead.value, 3);
    tools.setTool("line");
    tools.setValues({ visual: 4 });
    tools.press(press(20, 120));
    tools.press(press(40, 120));
    tools.press(press(40, 120)); // Clicking the last point finishes the line.
    assert.deepEqual(
      draft.document.value.items.map((item) => item.id),
      ["wall", "line-1", "bench", "occ"],
    );
    // Hand-computed: each rect is an absolute line round its corners (F6),
    // a fill is F8 x y, vis/pri set with F0/F2 and turn off with F1/F3.
    assert.deepEqual(
      [...draft.compiled.value.bytes],
      [
        ...[0xf0, 7], // Wall: vis 7
        ...[0xf6, 0, 0, 159, 0, 159, 111, 0, 111, 0, 0], // rect 0,0 159,111
        ...[0xf8, 80, 40], // fill 80,40
        // The new line carries both its pens, so it draws the same wherever it moves.
        ...[0xf0, 4], // vis 4
        0xf3, // pri off
        ...[0xf6, 20, 120, 40, 120], // line 20,120 40,120
        ...[0xf0, 6], // Bench: vis 6
        ...[0xf6, 44, 92, 116, 92, 116, 104, 44, 104, 44, 92], // rect 44,92 116,104
        0xf1, // Occluder: vis off
        ...[0xf2, 10], // pri 10
        ...[0xf6, 40, 90, 119, 90, 119, 105, 40, 105, 40, 90], // rect 40,90 119,105
        0xff, // end
      ],
    );
  });

  it("picks the colour and priority under the cursor into the lens's values", () => {
    const { tools, press, lens } = setup("visual");
    tools.setTool("pipette");
    tools.press(press(80, 92));
    assert.deepEqual(tools.current.value, { visual: 6, priority: null });
    lens.value = "priority";
    tools.press(press(80, 90));
    assert.deepEqual(tools.current.value, { visual: null, priority: 10 });
  });

  it("paints a brush stroke as one de-duplicated plot", () => {
    const { draft, tools, flush, press } = setup("visual");
    tools.setTool("brush");
    tools.setValues({ visual: 12 });
    tools.press(press(10, 150));
    tools.drag(press(14, 150));
    tools.drag(press(10, 150));
    flush();
    tools.release(press(10, 150));
    const plot = draft.source.value.split("\n").find((line) => line.startsWith("plot"));
    assert.equal(plot, "plot 10,150 11,150 12,150 13,150 14,150");
    assert.equal(draft.history.value.past.length, 1);
  });
});

describe("a finger on the canvas (useStudioInput)", () => {
  function pointers() {
    const context = setup("visual");
    const { pointer } = useStudioInput({
      tools: context.tools,
      selection: { canvasCell: ref(), announcement: computed(() => "") },
      fallback: { press() {}, drag() {}, release() {}, abort() {} },
      stage: () => null,
      host: null,
    });
    const from = (pointerType: string, x: number, y: number): PanePress => ({
      event: { pointerType, shiftKey: false } as PointerEvent,
      cell: p(x, y),
      handle: undefined,
    });
    return { ...context, pointer, from };
  }
  const drawn = ({ tools, draft }: ReturnType<typeof pointers>) =>
    (tools.path.value?.points.length ?? 0) + draft.history.value.past.length;

  for (const id of ["line", "polygon", "fill"] as const) {
    it(`${id}: a pinch leaves nothing, and a tap acts where the finger lifts`, () => {
      const bench = pointers();
      const { tools, pointer, from } = bench;
      tools.setTool(id);
      tools.setValues({ visual: 4 });
      // The browser takes the first finger away when a second one makes it a pinch.
      pointer.press(from("touch", 20, 130));
      pointer.drag(from("touch", 22, 130));
      pointer.abort();
      assert.equal(drawn(bench), 0);
      pointer.press(from("touch", 20, 130));
      assert.equal(drawn(bench), 0, "the finger still aims");
      pointer.drag(from("touch", 30, 140));
      pointer.release(from("touch", 30, 140));
      assert.equal(drawn(bench), 1);
      if (id !== "fill") assert.deepEqual(tools.path.value?.points, [p(30, 140)]);
      pointer.press(from("touch", 20, 130));
      pointer.release(from("touch", -4, 130));
      assert.equal(drawn(bench), 1, "off the picture, the finger changed its mind");
    });
  }
  it("the pipette picks where the finger lifts", () => {
    const { tools, pointer, from } = pointers();
    tools.setTool("pipette");
    const before = tools.current.value;
    pointer.press(from("touch", 80, 92));
    pointer.abort();
    assert.deepEqual(tools.current.value, before);
    pointer.press(from("touch", 80, 92));
    pointer.release(from("touch", 80, 92));
    assert.deepEqual(tools.current.value, { visual: 6, priority: null }, "the bench at 80,92");
  });
  for (const type of ["mouse", "pen"])
    it(`a ${type} acts as it presses`, () => {
      const bench = pointers();
      bench.tools.setTool("line");
      bench.pointer.press(bench.from(type, 20, 130));
      assert.deepEqual(bench.tools.path.value?.points, [p(20, 130)]);
    });
});

describe("the keyboard cursor (useStudioInput)", () => {
  /** A focusable canvas: Space there is the keyboard's click while the keys drive. */
  const stage = { closest: () => null, matches: () => true } as unknown as HTMLElement;
  /** The pointer last over `x`,`y` (unless null), then the canvas focused by keyboard. */
  function keys(lens: StudioLens, x: number | null, y = 0) {
    const context = setup(lens);
    const canvasCell = ref<{ x: number; y: number }>();
    const fallback = {
      presses: 0,
      press: () => fallback.presses++,
      drag() {},
      release() {},
      abort() {},
    };
    const input = useStudioInput({
      tools: context.tools,
      selection: { canvasCell, announcement: computed(() => "") },
      fallback,
      stage: () => stage,
    });
    if (x !== null) {
      input.pointer.hover(p(x, y));
      input.pointer.hover(undefined);
    }
    input.focus({ target: stage } as unknown as FocusEvent);
    const move = (dx: number, dy: number, times = 1) => {
      for (let k = 0; k < times; k++) assert.equal(input.move(dx, dy), true);
    };
    return { ...context, input, move, canvasCell, fallback };
  }

  it("starts at the centre, or where the pointer last was, and stays on the surface", () => {
    const fresh = keys("visual", null);
    fresh.tools.setTool("rect");
    assert.deepEqual(fresh.input.overlay.value.crosshair, p(80, 84));
    const { tools, input, move, canvasCell } = keys("visual", 3, 2);
    tools.setTool("line");
    assert.deepEqual(input.overlay.value.crosshair, p(3, 2));
    move(-8, -8);
    assert.deepEqual(input.cell.value, p(0, 0));
    assert.deepEqual(canvasCell.value, p(0, 0), "the inspector reads the cursor's pixel");
    assert.equal(input.spoken.value, "x 0 y 0");
    move(8, 8, 30);
    assert.deepEqual(input.cell.value, p(159, 167));
    input.blur();
    assert.equal(input.overlay.value.crosshair, null);
    assert.equal(canvasCell.value, undefined);
  });

  it("leaves the arrows to Select, and hides once the pointer presses", () => {
    const { tools, input, press, fallback } = keys("visual", 40, 40);
    assert.equal(input.move(1, 0), false, "Select nudges instead");
    assert.equal(input.click(false), false);
    assert.equal(input.overlay.value.crosshair, null);
    tools.setTool("fill");
    assert.deepEqual(input.overlay.value.crosshair, p(40, 40));
    tools.setTool("select");
    input.pointer.press(press(10, 10));
    assert.equal(fallback.presses, 1, "Select's press goes on to selection");
    tools.setTool("fill");
    assert.equal(input.keyboard.value, false);
    assert.equal(input.overlay.value.crosshair, null);
  });

  it("draws a rect: Space starts, the arrows size it, Space again finishes as one undo step", () => {
    const { draft, tools, input, move, flush, selectedId } = keys("visual", 10, 120);
    const before = draft.compiled.value;
    tools.setTool("rect");
    tools.filled.value = true;
    tools.setValues({ visual: 4 });
    assert.equal(input.click(false), true);
    assert.equal(input.spoken.value, "Rect from x 10 y 120");
    move(8, 8);
    move(1, 1, 2);
    flush();
    // The sized rect previews as the picture's own pixels, 10,120 to 20,130.
    const sized = draft.preview.value!.compiled;
    assert.equal(sized.visual[at(20, 130)], 4);
    assert.equal(sized.visual[at(21, 130)], before.visual[at(21, 130)]);
    assert.equal(input.click(false), true);
    assert.equal(draft.history.value.past.length, 1);
    assert.equal(selectedId.value, "rect-1");
    const after = draft.compiled.value;
    assert.deepEqual(after.priority, before.priority);
    assert.equal(after.visual[at(10, 120)], 4);
    assert.equal(after.visual[at(20, 130)], 4);
    assert.equal(after.visual[at(21, 130)], before.visual[at(21, 130)]);
  });

  it("clicks out a Wall line: Enter adds a point, Enter on the last point finishes", () => {
    const { draft, tools, input, move } = keys("priority", 10, 140);
    const before = draft.compiled.value;
    tools.setValues({ priority: 0 });
    tools.setTool("line");
    input.click(false);
    move(8, 0, 6);
    move(1, 0, 2);
    input.click(true);
    assert.equal(tools.path.value?.points.length, 2, "Enter off the last point adds one");
    assert.equal(draft.history.value.past.length, 0);
    input.click(true);
    assert.equal(tools.path.value, null);
    assert.equal(draft.history.value.past.length, 1);
    const item = draft.document.value.items.at(-1)!;
    assert.deepEqual([item.label, item.kind], ["Wall line 1", "walk"]);
    const after = draft.compiled.value;
    assert.deepEqual(after.visual, before.visual);
    for (let x = 10; x <= 60; x++) assert.equal(after.priority[at(x, 140)], 0);
  });

  it("closes a polygon with Enter on its last point", () => {
    const { draft, tools, input, move } = keys("visual", 10, 120);
    tools.setTool("polygon");
    input.click(false);
    move(8, 0, 3);
    input.click(false);
    move(0, 8, 2);
    input.click(false);
    input.click(true);
    assert.equal(tools.path.value, null);
    assert.equal(draft.document.value.items.at(-1)!.label, "Polygon 1");
    assert.match(draft.source.value, /polygon 10,120 34,120 34,136/);
  });

  it("paints with the pen down, and Esc lifts nothing into the picture", () => {
    const { draft, tools, input, move, flush } = keys("visual", 10, 150);
    tools.setTool("brush");
    tools.setValues({ visual: 12 });
    input.click(false);
    assert.equal(input.spoken.value, "Pen down at x 10 y 150");
    move(1, 0, 4);
    flush();
    input.click(false);
    assert.equal(input.spoken.value, "Pen up");
    const plot = draft.source.value.split("\n").find((line) => line.startsWith("plot"));
    assert.equal(plot, "plot 10,150 11,150 12,150 13,150 14,150");
    assert.equal(draft.history.value.past.length, 1);
    // Down again, a move, then Esc: the stroke is abandoned.
    input.click(false);
    move(0, -1, 3);
    assert.equal(tools.cancel(), true);
    assert.equal(draft.history.value.past.length, 1);
    assert.equal(draft.gesturing.value, false);
  });

  it("seeds a fill and picks with the pipette where the cursor stands", () => {
    const { draft, tools, input, move } = keys("visual", 80, 140);
    tools.setTool("fill");
    tools.setValues({ visual: 2 });
    input.click(false);
    assert.equal(draft.compiled.value.visual[at(80, 140)], 2);
    tools.setTool("pipette");
    move(0, -8, 6);
    input.click(true);
    assert.deepEqual(tools.current.value, { visual: 6, priority: null }, "the bench at 80,92");
  });

  it("Space on the keyboard's canvas clicks; anywhere else, or after the pointer, it pans", () => {
    const { tools, input, press } = keys("visual", 40, 40);
    tools.setTool("rect");
    const space = (target: unknown) => ({ key: " ", target }) as unknown as KeyboardEvent;
    assert.equal(input.spaceKey(space(stage), true), false, "left to the click");
    assert.equal(tools.spaceHeld.value, false);
    input.pointer.press(press(40, 40));
    tools.cancel();
    assert.equal(input.spaceKey(space(stage), true), true, "the pointer's Space pans");
    assert.equal(tools.spaceHeld.value, true);
  });

  it("lets go of a held Space released outside the studio, until the studio closes", () => {
    const keyup = (key: string) => Object.assign(new Event("keyup"), { key });
    const releases: [string, (host: { window: EventTarget; document: EventTarget }) => void][] = [
      ["a keyup another element keeps", (host) => host.window.dispatchEvent(keyup(" "))],
      ["the window losing focus", (host) => host.window.dispatchEvent(new Event("blur"))],
      ["the tab hiding", (host) => host.document.dispatchEvent(new Event("visibilitychange"))],
    ];
    for (const [name, leave] of releases) {
      const { tools } = setup("visual");
      const host = { window: new EventTarget(), document: new EventTarget() };
      const scope = effectScope();
      const input = scope.run(() =>
        useStudioInput({
          tools,
          selection: { canvasCell: ref(), announcement: computed(() => "") },
          fallback: { press() {}, drag() {}, release() {}, abort() {} },
          stage: () => stage,
          host,
        }),
      )!;
      const down = { key: " ", target: null } as unknown as KeyboardEvent;
      assert.equal(input.spaceKey(down, true), true);
      host.window.dispatchEvent(keyup("a"));
      assert.equal(tools.spaceHeld.value, true, "another key's keyup keeps panning");
      leave(host);
      assert.equal(tools.spaceHeld.value, false, name);
      // Closed, the studio no longer listens.
      scope.stop();
      tools.spaceHeld.value = true;
      leave(host);
      assert.equal(tools.spaceHeld.value, true, `${name}, after the studio closed`);
    }
  });
});
