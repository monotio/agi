import { test } from "node:test";
import assert from "node:assert/strict";
import {
  drawCelRegion,
  moveCelRegion,
  orderCelBoxes,
  reorderCelBoxes,
  assignCelLoop,
  mergeCelSuggestions,
  type CelBox,
} from "../src/creative/imageCelGeometry.ts";

const sheet = { width: 40, height: 24 };
function box(id: string, x = 0, y = 0): CelBox {
  return {
    id,
    edited: false,
    region: { x, y, width: 6, height: 12 },
    width: 6,
    height: 12,
    loop: 0,
  };
}
test("drawing snaps to pixels and nearby cel sizes, in either direction", () => {
  assert.deepEqual(drawCelRegion({ x: 21.6, y: 0.2 }, { x: 27.2, y: 11.3 }, sheet, [box("a")]), {
    x: 22,
    y: 0,
    width: 6,
    height: 12,
  });
  assert.deepEqual(drawCelRegion({ x: 9.1, y: 15.2 }, { x: -1, y: 2.2 }, sheet, []), {
    x: 0,
    y: 2,
    width: 9,
    height: 13,
  });
  assert.deepEqual(moveCelRegion(box("a").region, 99.2, -3, sheet), {
    x: 34,
    y: 0,
    width: 6,
    height: 12,
  });
});
test("default reading order and explicit reorder retain identities and loop assignments", () => {
  const boxes = [box("c", 0, 12), box("b", 12, 0), box("a")];
  const ordered = orderCelBoxes(boxes);
  assert.deepEqual(
    ordered.map((f) => f.id),
    ["a", "b", "c"],
  );
  const next = reorderCelBoxes(ordered, "c", "a");
  assert.deepEqual(
    next.map((f) => f.id),
    ["c", "a", "b"],
  );
  const painted = assignCelLoop(next, ["c", "b"], 7);
  assert.deepEqual(
    painted.map((f) => f.loop),
    [7, 0, 7],
  );
  assert.deepEqual(
    next.map((f) => f.loop),
    [0, 0, 0],
  );
  assert.throws(() => assignCelLoop(next, ["a"], 8), /loop/i);
});
test("finding cels keeps edited boxes and replaces only untouched suggestions", () => {
  const edited = { ...box("edited", 22), edited: true, loop: 1 };
  const next = mergeCelSuggestions([box("old"), edited], [box("new"), box("overlap", 22)]);
  assert.deepEqual(
    next.map((f) => f.id),
    ["edited", "new"],
  );
  assert.equal(next[0], edited);
});
test("a found cel is left out only where an edited box already marks its figure", () => {
  const at = (id: string, x: number, width: number, extra = {}) => ({
    ...box(id),
    region: { x, y: 0, width, height: 12 },
    ...extra,
  });
  const ids = (edited: CelBox[], found: CelBox[]) =>
    mergeCelSuggestions(edited, found).map((f) => f.id);
  const left = at("left", 0, 9, { edited: true });
  const right = at("right", 10, 9, { edited: true });
  assert.deepEqual(ids([left], [at("neighbour", 7, 9)]), ["left", "neighbour"]);
  assert.deepEqual(ids([left], [at("same", 2, 9)]), ["left"]);
  assert.deepEqual(ids([left, right], [at("both figures", 0, 19)]), ["left", "right"]);
});
test("a found cel joins the edited boxes' shared size only when it has that size", () => {
  const edited = { ...box("edited"), edited: true, linked: true };
  const found = [
    { ...box("same", 10), linked: true },
    { ...box("other", 20), linked: true, region: { x: 20, y: 0, width: 9, height: 12 } },
  ];
  assert.deepEqual(
    mergeCelSuggestions([edited], found).map((f) => f.linked),
    [true, true, false],
  );
  assert.deepEqual(
    mergeCelSuggestions([], found).map((f) => f.linked),
    [true, true],
  );
});

test("figures with uneven tops keep left-to-right order within each row", () => {
  const boxes = [box("c", 20, 2), box("a", 0, 5), box("b", 10, 3), box("d", 0, 18)];
  assert.deepEqual(
    orderCelBoxes(boxes).map((f) => f.id),
    ["a", "b", "c", "d"],
  );
  assert.deepEqual(
    boxes.map((f) => f.id),
    ["c", "a", "b", "d"],
  );
});

test("found figures share the smallest crop size that contains each figure", async () => {
  const { linkFoundCels } = await import("../src/creative/imageCelGeometry.ts");
  const boxes = [
    { ...box("a"), height: 24 },
    { ...box("b", 10, 4), region: { x: 10, y: 4, width: 8, height: 14 }, height: 24 },
    { ...box("edge", 34, 12), height: 24 },
  ];
  const linked = linkFoundCels(boxes, sheet);
  assert.deepEqual(
    linked.map((f) => f.region),
    [
      { x: 0, y: 0, width: 8, height: 14 },
      { x: 10, y: 4, width: 8, height: 14 },
      { x: 32, y: 10, width: 8, height: 14 },
    ],
  );
  assert.deepEqual(
    linked.map((f) => [f.width, f.height, f.linked, f.edited]),
    [
      [14, 24, true, false],
      [14, 24, true, false],
      [14, 24, true, false],
    ],
  );
  for (const [i, f] of linked.entries()) {
    const figure = boxes[i]!.region;
    assert.ok(f.region.x <= figure.x && f.region.y <= figure.y);
    assert.ok(f.region.x + f.region.width >= figure.x + figure.width);
    assert.ok(f.region.y + f.region.height >= figure.y + figure.height);
  }
  assert.equal(boxes[0]!.region.width, 6);
});
