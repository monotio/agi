/** The one rule for two changes to one part of the game: the creator's, and the game's or the Agent's. */
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import { mergeDocumentDraft } from "./projectDocumentMerge.ts";
import { judgePartDraft, partBaseOf } from "./projectPartDraftRule.ts";
import type { PartBase } from "./projectPartDraftRecords.ts";
import { mergeText } from "./projectTextMerge.ts";

/** Parts held as text that merge line by line: LOGIC, picture source and the Notes. */
const TEXT_PART = /^(?:(?:logic|picture):\d+|notes)$/;

export interface PartVersions {
  readonly key: string;
  /** What both changes started from; `undefined` when unknown. */
  readonly base: PartBase | undefined;
  /** The content behind `base`, where it is at hand. Without it no text merges. */
  readonly typed?: ProjectContent | null | undefined;
  /** The game's version, or the one that the Agent finished. */
  readonly theirs: ProjectContent | null | undefined;
  /** The creator's version. It stays where both changed one entry. */
  readonly mine: ProjectContent | null | undefined;
  /** Both versions are saved games, not unsaved edits: a World's Launches count too. */
  readonly saved?: boolean;
  /** Whether the creator's text compiles where it was typed, or the merged one where it goes. */
  readonly compiles?: ((text: string, side: "mine" | "merged") => boolean) | undefined;
}

export interface PartMerge {
  /**
   * `hidden`, `keep` and `remove` as `judgePartDraft` says. `merge`: joined entry by entry.
   * `combine`: joined line by line. `choose`: the creator needs both versions.
   */
  readonly verdict: ReturnType<typeof judgePartDraft> | "combine";
  /** The part with both changes; the creator's version while there is a choice. */
  readonly content: ProjectContent | null;
  /** Both changed one entry, and the creator's stayed. */
  readonly overlap: boolean;
}

export function mergePart(part: PartVersions): PartMerge {
  const { key, base, typed, compiles, saved } = part;
  const [theirs, mine] = [part.theirs ?? undefined, part.mine ?? null];
  const verdict = judgePartDraft({ key, base, game: theirs, draft: mine });
  const from = verdict === "keep" ? theirs : typed;
  const known = () => base !== undefined && base === partBaseOf(from);
  // A World's Launches follow the game even where the rest of it needs no merge.
  if (verdict === "merge" || key === "world") {
    const start = known() ? { content: from ?? undefined } : undefined;
    return { verdict, ...mergeDocumentDraft(key, start, theirs, mine, saved) };
  }
  if (verdict === "choose" && TEXT_PART.test(key) && known())
    if (typeof typed === "string" && typeof theirs === "string" && typeof mine === "string") {
      const content = mergeText(typed, theirs, mine);
      const check = key === "notes" ? undefined : compiles;
      // A merged text that stops compiling where the creator's own did is a clash as well.
      if (content !== undefined && (!check?.(mine, "mine") || check(content, "merged")))
        return { verdict: "combine", content, overlap: false };
    }
  return { verdict, content: verdict === "remove" ? (theirs ?? null) : mine, overlap: false };
}
