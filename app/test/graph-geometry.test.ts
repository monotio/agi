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

/** How much of a line lies under rooms, in steps of a hundredth of it. */
function covered(d: string, rooms: Record<number, { x: number; y: number }>): number {
  const n = d.match(/-?[\d.]+/g)!.map(Number);
  const points = Array.from({ length: n.length / 2 }, (_, i) => [n[2 * i]!, n[2 * i + 1]!]);
  return Array.from({ length: 101 }, (_, i) => {
    let at = points;
    while (at.length > 1)
      at = at
        .slice(1)
        .map(([x, y], k) => [
          at[k]![0]! + ((x! - at[k]![0]!) * i) / 100,
          at[k]![1]! + ((y! - at[k]![1]!) * i) / 100,
        ]);
    const [x, y] = at[0] as [number, number];
    return Object.values(rooms).some(
      (room) => x > room.x && x < room.x + NODE_W && y > room.y && y < room.y + NODE_H,
    );
  }).filter(Boolean).length;
}

test("a line goes round the rooms that stand in its way, and can be seen all the way", () => {
  for (const far of [2, 3, 5]) {
    for (const [name, place] of [
      ["row", (i: number) => at(i, 0)],
      ["column", (i: number) => at(0, i)],
      ["slope", (i: number) => at(i, i)],
    ] as const) {
      const rooms = Object.fromEntries(
        Array.from({ length: far + 1 }, (_, i) => [i + 1, place(i)]),
      );
      for (const [from, to] of [
        [1, far + 1],
        [far + 1, 1],
      ] as const) {
        const [round] = line(rooms, [from, to, "static"]);
        // On a long slope the line can touch the corner of a room.
        const most = name === "slope" ? 1 : 0;
        assert.ok(covered(round!.d, rooms) <= most, `${name}, ${from} to ${to}: ${round!.d}`);
      }
    }
  }
});

test("a line between the rooms of a full map stays in the space between them", () => {
  const rooms = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [i + 1, at(i % 4, Math.floor(i / 4))]),
  );
  for (const [from, to] of [
    [5, 8],
    [8, 5],
    [2, 10],
    [10, 2],
  ] as const) {
    const [round] = line(rooms, [from, to, "static"]);
    assert.equal(covered(round!.d, rooms), 0, `room ${from} to ${to}: ${round!.d}`);
  }
});

test("a line goes round on the side that is free", () => {
  const rooms = { 1: at(1, 0), 2: at(1, 1), 3: at(1, 2) };
  for (const x of [130, 190]) {
    const more = { ...rooms, 4: { x: x === 130 ? 20 : 300, y: 138 } };
    const [round] = line(more, [1, 3, "static"]);
    assert.equal(covered(round!.d, more), 0, round!.d);
  }
});

test("a line that passes beside a room stays straight", () => {
  const rooms = { 1: at(0, 0), 2: at(1, 0), 3: at(2, 0), 4: at(1, 1) };
  const [diagonal] = line(rooms, [1, 4, "static"]);
  assert.match(diagonal!.d, /^M \S+ \S+ L \S+ \S+$/);
});
