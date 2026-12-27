/**
 * The clearly-derived disassembly preview for a bytes-only LOGIC. Nothing here
 * mutates a draft — this is a pure read over the editable project.
 */
import { disassembleLogic } from "../../../../src/logic/disassembler.ts";
import { PROFILES, type ProfileId } from "../../../../src/runtime/profile.ts";

/**
 * A derived reading of retained LOGIC bytes for orientation only: the
 * disassembly is a preview the host marks as derived; it is never installed
 * as the document's authored source.
 */
export function derivedLogicSource(
  payload: Uint8Array,
  profileId: ProfileId,
  words: readonly (readonly [string, number])[],
): { readonly source: string } {
  try {
    return {
      source: disassembleLogic(payload, {
        profile: PROFILES[profileId],
        dictionary: new Map(words),
      }),
    };
  } catch (error) {
    return {
      source: `// The logic does not disassemble: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
