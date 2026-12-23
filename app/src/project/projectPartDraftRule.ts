/** How one unsaved edit stands against its own part of the game. */
import {
  projectContentHash,
  sameProjectContent,
  type ProjectContent,
} from "../../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import type { PartBase } from "./projectPartDraftRecords.ts";
import { sameWorldGameContent } from "./projectWorld.ts";

export function partBaseOf(content: ProjectContent | null | undefined): PartBase {
  return content == null ? null : projectContentHash(content, sha256Hex);
}

export function samePartContent(
  key: string,
  a: ProjectContent | null | undefined,
  b: ProjectContent | null | undefined,
): boolean {
  return (key === "world" ? sameWorldGameContent : sameProjectContent)(a, b);
}

/** Parts the creator opens and edits by themselves. Other documents change along with them. */
function partHasEditor(key: string): boolean {
  return (
    /^(?:logic|picture|view|sound):/.test(key) || ["words", "inventory", "notes"].includes(key)
  );
}

/**
 * - `hidden`: the game already holds the edit, so no change shows. Its record stays until a save
 *   or Update clears it.
 * - `keep`: the game left the part alone.
 * - `remove`: the edit equals the part it was typed over, so nothing of the creator's is in it.
 * - `choose`: the game and the edit both changed the part, or the part it was typed over is
 *   unknown. The edit waits for the creator.
 * - `keepUnmatched`: the part it was typed over is unknown and the part has no editor of its own
 *   to show a choice in, so the edit stays and the creator is told.
 */
type PartDraftVerdict = "hidden" | "keep" | "remove" | "choose" | "keepUnmatched";

export function judgePartDraft(part: {
  readonly key: string;
  /** The game's part the edit was last reconciled with; `undefined` when unknown. */
  readonly base: PartBase | undefined;
  readonly game: ProjectContent | undefined;
  readonly draft: ProjectContent | null;
}): PartDraftVerdict {
  if (samePartContent(part.key, part.draft, part.game)) return "hidden";
  if (part.base === undefined) return partHasEditor(part.key) ? "choose" : "keepUnmatched";
  if (partBaseOf(part.game) === part.base) return "keep";
  if (partBaseOf(part.draft) === part.base) return "remove";
  return "choose";
}
