/**
 * The room graph's geometry: the size of a room, and one line for each pair of
 * rooms with exits between them. Pure, so WorldGraph.vue only draws it.
 */
import type { RoomGraphEdge } from "../../../src/agent/roomMap.ts";

export const NODE_W = 128;
/** Picture area height; the caption strip sits below it inside the node. */
export const IMG_H = 80;
export const NODE_H = IMG_H + 22;
/** How far a line bends to go round a room that stands in its way. */
const BEND = 150;

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The line between two rooms, whichever ways lead between them. */
export interface PairLine {
  readonly key: string;
  readonly a: number;
  readonly b: number;
  readonly d: string;
  /** The middle of the line, which a bend can put outside the rooms. */
  readonly middle: Point;
  /** A way is in the game. Without one, all of them are only planned. */
  readonly made: boolean;
  /** Every way leads from `a` to `b`. */
  readonly oneWay: boolean;
}

export function pairLines(
  edges: readonly RoomGraphEdge[],
  posOf: (room: number) => Point,
  rooms: readonly number[],
): PairLine[] {
  const pairs = new Map<string, { a: number; b: number; back: boolean; made: boolean }>();
  for (const { from, to, provenance } of edges) {
    if (from === to) continue;
    const pair = pairs.get(`${from}|${to}`) ?? pairs.get(`${to}|${from}`);
    const made = provenance !== "planned";
    if (!pair) pairs.set(`${from}|${to}`, { a: from, b: to, back: false, made });
    else {
      pair.back ||= from === pair.b;
      pair.made ||= made;
    }
  }
  return [...pairs].map(([key, { a, b, back, made }]) => {
    const from = centre(posOf(a));
    const to = centre(posOf(b));
    const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    const dir = { x: (to.x - from.x) / length, y: (to.y - from.y) / length };
    // The line stops at the borders, or the rooms would cover its ends.
    const inset = toBorder(dir);
    const s = { x: from.x + dir.x * inset, y: from.y + dir.y * inset };
    const e = { x: to.x - dir.x * inset, y: to.y - dir.y * inset };
    const crossed = rooms.some((room) => room !== a && room !== b && crosses(s, e, posOf(room)));
    const straight = { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 };
    const c = { x: straight.x - dir.y * BEND, y: straight.y + dir.x * BEND };
    return {
      key,
      a,
      b,
      d: crossed
        ? `M ${s.x} ${s.y} Q ${c.x} ${c.y} ${e.x} ${e.y}`
        : `M ${s.x} ${s.y} L ${e.x} ${e.y}`,
      middle: crossed ? { x: (straight.x + c.x) / 2, y: (straight.y + c.y) / 2 } : straight,
      made,
      oneWay: !back,
    };
  });
}

const centre = ({ x, y }: Point) => ({ x: x + NODE_W / 2, y: y + NODE_H / 2 });

/** From a room's centre to its border along a direction, and a little space for the arrowhead. */
function toBorder(dir: Point): number {
  return Math.min((NODE_W / 2 + 4) / Math.abs(dir.x), (NODE_H / 2 + 4) / Math.abs(dir.y));
}

/** Whether the line from `s` to `e` runs under the room that stands at `at`. */
function crosses(s: Point, e: Point, at: Point): boolean {
  let first = 0;
  let last = 1;
  for (const [start, end, low, high] of [
    [s.x, e.x, at.x, at.x + NODE_W],
    [s.y, e.y, at.y, at.y + NODE_H],
  ] as const) {
    if (start === end) {
      if (start <= low || start >= high) return false;
      continue;
    }
    const into = (low - start) / (end - start);
    const out = (high - start) / (end - start);
    first = Math.max(first, Math.min(into, out));
    last = Math.min(last, Math.max(into, out));
    if (first >= last) return false;
  }
  return true;
}
