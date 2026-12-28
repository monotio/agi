import assert from "node:assert/strict";
import { test } from "node:test";
import { roomExits } from "../src/world/roomExits.ts";
import type { RoomGraphEdge } from "../../src/agent/roomMap.ts";

const planned = (label: string, to: number): RoomGraphEdge => ({
  from: 1,
  to,
  provenance: "planned",
  label,
});
const way = (to: number, label?: string, provenance: "static" | "observed" = "static") =>
  ({ from: 1, to, provenance, ...(label ? { label } : {}) }) as RoomGraphEdge;
const rows = (...edges: RoomGraphEdge[]) =>
  roomExits(edges, 1).map(({ name, to, made }) => `${name}>${to} ${made ? "in" : "planned"}`);

test("an exit is planned until the game has a way for it", () => {
  assert.deepEqual(rows(planned("north", 2)), ["north>2 planned"]);
  assert.deepEqual(rows(planned("north", 2), way(2, "top")), ["north>2 in"]);
  assert.deepEqual(rows(planned("door", 2), way(2)), ["door>2 in"]);
  // One way is one exit, and the side says which.
  assert.deepEqual(rows(planned("door", 2), planned("east", 2), way(2, "right")), [
    "door>2 planned",
    "east>2 in",
  ]);
  assert.deepEqual(rows(planned("door", 2), planned("window", 2), way(2)), [
    "door>2 in",
    "window>2 planned",
  ]);
});

test("a planned exit on one side is not made by a way on another side", () => {
  assert.deepEqual(rows(planned("north", 2), way(2, "right")), ["north>2 planned", "east>2 in"]);
  assert.deepEqual(rows(planned("east", 2), planned("west", 2), way(2, "left")), [
    "east>2 planned",
    "west>2 in",
  ]);
  // A name that is no side can be any way.
  assert.deepEqual(rows(planned("door", 2), way(2, "right")), ["door>2 in"]);
});

test("a way that only the game has shows its side, once however it is known", () => {
  assert.deepEqual(rows(planned("north", 2), way(3, "left"), way(3, "left", "observed"), way(4)), [
    "north>2 planned",
    "west>3 in",
    ">4 in",
  ]);
  assert.deepEqual(roomExits([way(3, "left")], 1)[0]!.planned, false);
});

test("other rooms' ways, the room itself and room 0 are no exits", () => {
  assert.deepEqual(rows({ ...way(5), from: 2 }, way(1, "top"), way(0)), []);
});
