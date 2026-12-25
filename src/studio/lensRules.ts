/**
 * PICTURE editor lens rules, shared by the creator's own edits
 * (app/src/studio/studioLocks.ts) and AI proposals (agentScope.ts) so both
 * pass the same validators. Each lens locks the plane it is not about:
 * Visual locks the priority plane, Priority locks the visual plane.
 * Unlocking is explicit and lasts for the Studio session. The locks guard
 * painting and editing within a plane; whole items move whole
 * (`editUnlocks`).
 */

import type { PicturePlane } from "./pictureQuery.ts";

export type StudioLens = "visual" | "priority";

/** What the creator unlocked for this Studio session. */
export interface LensUnlocks {
  /** Visual may change under the Priority lens. */
  readonly visual: boolean;
  /** Priority may change under the Visual lens. */
  readonly priority: boolean;
}

export const NO_UNLOCKS: LensUnlocks = { visual: false, priority: false };
const ALL_UNLOCKS: LensUnlocks = { visual: true, priority: true };

/** Operations that intentionally change whole items, including derived priority. */
export const WHOLE_ITEM_OPERATIONS: readonly string[] = [
  "moveItem",
  "duplicateItem",
  "deleteItem",
  "addPriority",
  "standInRoom",
];

/**
 * Whole items move whole: an edit that only moves, copies or deletes whole
 * items carries every plane they draw (the visual and the priority plane's
 * priority and control lines) in any lens, so no lens lock refuses it. The
 * locks guard painting and editing within a plane: new shapes, fills,
 * colours, priority values and points. The unlocks an edit is checked under,
 * `wholeItems` saying whether it only takes whole items.
 */
export function editUnlocks(unlocks: LensUnlocks, wholeItems: boolean): LensUnlocks {
  return wholeItems ? ALL_UNLOCKS : unlocks;
}

/** The planes `lens` keeps locked, less those unlocked. */
export function lockedPlanes(lens: StudioLens, unlocks: LensUnlocks): PicturePlane[] {
  if (lens === "visual") return unlocks.priority ? [] : ["priority"];
  return unlocks.visual ? [] : ["visual"];
}
