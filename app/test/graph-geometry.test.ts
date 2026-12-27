import assert from "node:assert/strict";
import { test } from "node:test";
import { NODE_H, NODE_W, pairLines } from "../src/world/graphGeometry.ts";
import type { RoomGraphEdge } from "../../src/agent/roomMap.ts";

/** Rooms on a grid with some space between them. */
const at = (column: number, row: number) => ({ x: column * 160, y: row * 138 });
const line = (
  rooms: Record<number, { x: number; y: number }>,
  ...edges: [from: number, to: number, provenance: RoomGraphEdge["provenance"]][]
) =>
  pairLines(
    edges.map(([from, to, provenance]) => ({ from, to, provenance })),
    (room) => rooms[room]!,
    Object.keys(rooms).map(Number),
  );

test("two rooms have one line, however many ways lead between them", () => {
  const rooms = { 1: at(0, 0), 2: at(1, 0) };
  const [there, ...more] = line(rooms, [1, 2, "planned"]);
  assert.equal(more.length, 0);
  assert.deepEqual([there!.oneWay, there!.made], [true, false]);
  const both = line(
    rooms,
    [1, 2, "planned"],
    [2, 1, "planned"],
    [1, 2, "static"],
    [1, 1, "static"],
  );
  assert.equal(both.length, 1);
  assert.deepEqual([both[0]!.oneWay, both[0]!.made], [false, true]);
});

test("a line stops at the borders of its rooms", () => {
  const [between] = line({ 1: at(0, 0), 2: at(1, 0) }, [1, 2, "static"]);
  const [x1, y1, x2, y2] = between!.d.match(/-?[\d.]+/g)!.map(Number);
  assert.ok(x1! >= NODE_W && x2! <= 160);
  assert.equal(y1, NODE_H / 2);
  assert.equal(y2, NODE_H / 2);
});

test("a line goes round a room that stands in its way, and only then", () => {
  const rooms = { 1: at(0, 0), 2: at(1, 0), 3: at(2, 0), 4: at(1, 1) };
  const [round] = line(rooms, [1, 3, "static"]);
  assert.match(round!.d, /Q/);
  assert.ok(Math.abs(round!.middle.y - NODE_H / 2) > NODE_H / 2, "it clears the room between");
  const [diagonal] = line(rooms, [1, 4, "static"]);
  assert.doesNotMatch(diagonal!.d, /Q/, "a line that passes beside a room stays straight");
});
