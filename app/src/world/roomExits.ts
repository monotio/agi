/** The ways out of a room, as its card on the map lists them. */
import type { RoomGraphEdge } from "../../../src/agent/roomMap.ts";

export interface RoomExit {
  readonly to: number;
  /** Its name in the plan, or the side of the picture that leads there. */
  readonly name: string;
  /** The plan has it under this name. */
  readonly planned: boolean;
  /** The game has it. */
  readonly made: boolean;
}

/** The game knows sides of the picture, and people write compass words. */
const COMPASS: Record<string, string> = {
  top: "north",
  up: "north",
  right: "east",
  bottom: "south",
  down: "south",
  left: "west",
};
const side = (name: string) => COMPASS[name.toLowerCase()] ?? name.toLowerCase();
const isSide = (name: string) => Object.values(COMPASS).includes(side(name));

/**
 * Every exit once. An exit of the plan is in the game when the game has a way to the same room on
 * its side, or else one that no other exit accounts for and that is not on another side.
 */
export function roomExits(edges: readonly RoomGraphEdge[], room: number): RoomExit[] {
  const out = edges.filter(({ from, to }) => from === room && to !== room && to !== 0);
  const ways = new Map<number, Set<string>>();
  for (const { to, label, provenance } of out)
    if (provenance !== "planned") ways.set(to, (ways.get(to) ?? new Set()).add(side(label ?? "")));
  const planned = out.filter(({ provenance }) => provenance === "planned");
  const bySide = new Set(
    planned.filter(({ to, label }) => ways.get(to)?.delete(side(label ?? ""))),
  );
  const exits = planned.map((exit) => {
    const { to, label = "" } = exit;
    const way = [...(ways.get(to) ?? [])].find((name) => !isSide(label) || !isSide(name));
    const made = bySide.has(exit) || way !== undefined;
    if (!bySide.has(exit) && way !== undefined) ways.get(to)!.delete(way);
    return { to, name: label, planned: true, made };
  });
  for (const [to, names] of ways)
    for (const name of names) exits.push({ to, name, planned: false, made: true });
  return exits;
}
