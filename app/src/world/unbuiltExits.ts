/**
 * Lazy bytecode inspection for unbuilt room exits shown in the Download dialog,
 * plus the targeted Agent prompt that inspects and seals them cleanly.
 */
import { scanUnbuiltRoomExits, type UnbuiltRoomExit } from "../../../src/agent/roomFlow.ts";
import { openContainer } from "../../../src/container/container.ts";
import { detectProfile, type ProfileId } from "../../../src/runtime/profile.ts";

/** The exits in a game's compiled LOGIC files that lead to rooms it does not have. */
export function findUnbuiltExitsInFiles(
  files: Readonly<Record<string, Uint8Array>>,
  profile?: ProfileId,
): UnbuiltRoomExit[] {
  const fileMap = new Map(Object.entries(files));
  const resolvedProfile = detectProfile(fileMap, profile);
  const container = openContainer(fileMap, { profile: resolvedProfile });
  const logics = new Map<number, Uint8Array>();
  for (let num = 0; num < 256; num++) {
    try {
      const payload = container.getResource("logic", num);
      if (payload) logics.set(num, payload);
    } catch {
      /* An unreadable LOGIC names no exits. */
    }
  }
  return scanUnbuiltRoomExits(logics, resolvedProfile);
}

/** Build a clear, targeted Agent request that inspects owning LOGIC resources before sealing exits. */
export function buildSealExitsPrompt(exits: readonly UnbuiltRoomExit[]): string {
  const list = exits
    .map((exit) => {
      const origin = `LOGIC ${exit.from}`;
      return exit.direct === false
        ? `${origin} -> Room ${exit.to} (variable dispatch)`
        : `${origin} -> Room ${exit.to}`;
    })
    .join(", ");
  return `Inspect the listed LOGIC resources and seal any unfinished room exits so this game can be exported cleanly without stopping in another AGI interpreter: ${list}. Read each owning LOGIC first before editing, preserve valid destinations of any variable dispatch, and replace transitions to absent rooms with a calm in-world message or blocked boundary while keeping all existing built rooms intact.`;
}
