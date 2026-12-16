import type { AuthoringState } from "../../../../src/authoring/authoringState.ts";
import { readWorldLaunches, type WorldLaunches } from "../../../../src/authoring/launches.ts";

function launchRoomKeys(launches: WorldLaunches): Map<number, string> {
  if (!launches || typeof launches !== "object" || Array.isArray(launches))
    throw new Error("Invalid launches: expected an object.");
  const keys = new Map<number, string>();
  for (const key of Object.keys(launches)) {
    const room = Number(key);
    if (/\D/.test(key) || room < 1 || room > 255)
      throw new Error(`Invalid launches room '${key}'.`);
    const previous = keys.get(room);
    if (previous !== undefined)
      throw new Error(`Room ${room} has competing Launch keys '${previous}' and '${key}'.`);
    keys.set(room, key);
  }
  return keys;
}

/** Keep the saved bytes available for repair while the rest of the world opens. */
export function inspectLaunches(world: AuthoringState["world"]): {
  launches: WorldLaunches;
  error: string;
  room?: number;
  repair?: "room-keys" | "inputs";
} {
  const launches = world.launches;
  if (launches === undefined) return { launches: {}, error: "" };
  try {
    return { launches: readWorldLaunches(launches), error: "" };
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    let keys: Map<number, string>;
    try {
      keys = launchRoomKeys(launches);
    } catch (cause) {
      return { launches: {}, error: cause instanceof Error ? cause.message : String(cause) };
    }
    for (const [room, key] of keys)
      if (key !== String(room)) return { launches: {}, error, room, repair: "room-keys" };
    for (const [room, key] of keys) {
      try {
        readWorldLaunches({ [key]: launches[key] });
      } catch {
        return { launches: {}, error, room, repair: "inputs" };
      }
    }
    return { launches: {}, error };
  }
}

/** Repair room keys and transition-owned inputs, then validate the complete result. */
export function repairLaunches(world: AuthoringState["world"]): AuthoringState["world"] {
  const next = structuredClone(world);
  if (next.launches === undefined) return next;
  const repaired: WorldLaunches = {};
  for (const [room, key] of launchRoomKeys(next.launches)) {
    const launches = next.launches[key]!;
    for (const launch of launches.entries) {
      if (launch.variables) {
        delete launch.variables["0"];
        delete launch.variables["2"];
      }
      if (launch.flags) delete launch.flags["5"];
    }
    repaired[room] = launches;
  }
  next.launches = readWorldLaunches(repaired);
  return next;
}
