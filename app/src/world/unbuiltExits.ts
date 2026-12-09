/**
 * Lazy bytecode inspection for unbuilt room exits shown in the Download dialog,
 * plus the targeted Agent prompt that seals them cleanly for standalone export.
 */
import { findUnbuiltRoomExits, type UnbuiltRoomExit } from "../../../src/agent/roomFlow.ts";
import { openContainer } from "../../../src/container/container.ts";
import { detectProfile, type ProfileId } from "../../../src/runtime/profile.ts";

export type { UnbuiltRoomExit };

/** Scan a game's compiled LOGIC files for `new.room(N)` transitions to absent rooms. */
export function findUnbuiltExitsInFiles(
  files: Readonly<Record<string, Uint8Array>>,
  profile?: ProfileId,
): UnbuiltRoomExit[] {
  const fileMap = new Map(Object.entries(files));
  const resolvedProfile = detectProfile(fileMap, profile);
  const container = openContainer(fileMap, { profile: resolvedProfile });
  const logics = new Map<number, Uint8Array>();
  for (let num = 0; num < 256; num++) {
    const payload = container.getResource("logic", num);
    if (payload) logics.set(num, payload);
  }
  return findUnbuiltRoomExits(logics, resolvedProfile);
}

/** Build a clear, targeted Agent request to seal the exact unbuilt room exits. */
export function buildSealExitsPrompt(exits: readonly UnbuiltRoomExit[]): string {
  const list = exits.map((exit) => `Room ${exit.from} to Room ${exit.to}`).join(", ");
  return `Seal the unbuilt room exits so this game can be exported cleanly without stopping in another AGI interpreter: ${list}. Replace each new.room transition targeting a missing room with a calm in-world message or blocked boundary, keeping all existing built rooms intact.`;
}
