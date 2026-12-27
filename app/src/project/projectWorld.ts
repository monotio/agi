import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import { mergePart } from "./projectPartMerge.ts";
import { partBaseOf } from "./projectPartDraftRule.ts";

function world(content: ProjectContent | null | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(content == null ? "{}" : String(content));
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected world JSON.");
  return value as Record<string, unknown>;
}

/** Copy only the edited Launches, keeping the accepted room plan. */
export function copyWorldLaunches(
  base: ProjectContent | null | undefined,
  edited: ProjectContent,
): string {
  const before = world(base);
  const after = world(edited);
  if (after["launches"] === undefined) delete before["launches"];
  else before["launches"] = after["launches"];
  return JSON.stringify(before);
}

/** Merge a creator's saved Launch edit with the World as it is now. */
export function mergeWorldLaunches(
  before: ProjectContent | null | undefined,
  after: ProjectContent | null | undefined,
  edited: ProjectContent,
): string {
  const base = copyWorldLaunches(after, before ?? "{}");
  const mine = copyWorldLaunches(after, edited);
  return String(rebaseWorldDraft(base, after ?? undefined, mine, true) ?? mine);
}

/**
 * Carry untouched world fields forward while retaining every local edit.
 * Launches are saved metadata, never drafts, so they always follow the saved world.
 */
export function rebaseWorldDraft(
  before: ProjectContent | undefined,
  after: ProjectContent | undefined,
  draft: ProjectContent | null,
  saved = false,
): ProjectContent | null {
  const base = partBaseOf(before);
  return mergePart({ key: "world", base, typed: before, theirs: after, mine: draft, saved })
    .content;
}
