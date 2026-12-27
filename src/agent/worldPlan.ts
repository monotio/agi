/**
 * The map's edits to the world plan. Each one changes the plan it is given, which is the plan of the
 * project when the edit runs, or throws the sentence that says why it cannot. The result keeps the
 * limits that the Agent's update_plan has too.
 *
 * Layout and notes stay in the map sidecar — they are UI data, not plan data.
 */
import { validateAuthoringState, type AuthoringState } from "./authoringState.ts";
import { pruneRoomLaunches } from "../authoring/launches.ts";

export type WorldPlan = AuthoringState["world"];

/** The plan as a world document stores it, checked against the shared limits. */
export function worldDocument(plan: WorldPlan): string {
  return JSON.stringify(validateAuthoringState({ version: 1, bindings: {}, world: plan }).world);
}

function plannedRoom(plan: WorldPlan, room: number): WorldPlan["rooms"][string] {
  const entry = plan.rooms[String(room)];
  if (!entry) throw new Error(`Room ${room} is not in the plan.`);
  return entry;
}

/** Add a room at the lowest number that neither the plan nor `taken` has. Returns the number. */
export function addRoom(
  plan: WorldPlan,
  room: { readonly title: string; readonly description: string },
  taken: ReadonlySet<number>,
): number {
  if (!room.title.trim()) throw new Error("A room needs a name.");
  let num = 1;
  while (plan.rooms[String(num)] || taken.has(num)) num++;
  if (num > 255) throw new Error("No free room numbers remain.");
  plan.rooms[String(num)] = {
    title: room.title.trim(),
    description: room.description.trim(),
    exits: {},
  };
  return num;
}

/** A room of the game that the plan does not have gets an entry with its `name` and no text. */
export function enterRoom(plan: WorldPlan, room: number, name = `Room ${room}`): void {
  plan.rooms[String(room)] ??= {
    title: name,
    titleIsDefault: true,
    description: "",
    exits: {},
  };
}

export function renameRoom(plan: WorldPlan, room: number, title: string): void {
  const entry = plannedRoom(plan, room);
  if (!title.trim()) throw new Error("A room needs a name.");
  entry.title = title.trim();
  delete entry.titleIsDefault;
}

/** What happens in the room. */
export function describeRoom(plan: WorldPlan, room: number, description: string): void {
  plannedRoom(plan, room).description = description.trim();
}

/** Remove a planned room with its launches and every exit that leads to it. */
export function removeRoom(plan: WorldPlan, room: number): void {
  plannedRoom(plan, room);
  delete plan.rooms[String(room)];
  for (const entry of Object.values(plan.rooms))
    for (const [name, target] of Object.entries(entry.exits))
      if (target === room) delete entry.exits[name];
  const { launches } = pruneRoomLaunches(plan, room);
  if (launches) plan.launches = launches;
  else delete plan.launches;
}

export function addExit(plan: WorldPlan, from: number, name: string, to: number): void {
  const entry = plannedRoom(plan, from);
  const label = name.trim();
  if (!label) throw new Error("An exit needs a name.");
  plannedRoom(plan, to);
  const before = entry.exits[label];
  if (before !== undefined && before !== to)
    throw new Error(`Exit “${label}” leads to room ${before} already. Give this one another name.`);
  entry.exits[label] = to;
}

/** Remove the exit that led to `to`. One that leads elsewhere by now stays. */
export function removeExit(plan: WorldPlan, from: number, name: string, to: number): void {
  const { exits } = plannedRoom(plan, from);
  if (exits[name] !== undefined && exits[name] !== to)
    throw new Error(`Exit “${name}” leads to room ${exits[name]} now. It is still there.`);
  delete exits[name];
}
