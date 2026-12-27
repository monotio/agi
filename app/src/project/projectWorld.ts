import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import { mergeDocumentDraft, type MergedDocument } from "./projectDocumentMerge.ts";

function world(content: ProjectContent | null | undefined): Record<string, unknown> {
  const value: unknown = JSON.parse(content == null ? "{}" : String(content));
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected world JSON.");
  return value as Record<string, unknown>;
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, ordered(entry)]),
    );
  return value;
}

/** Launch configurations are saved project metadata; the rest of the world needs Update. */
export function sameWorldGameContent(
  a: ProjectContent | null | undefined,
  b: ProjectContent | null | undefined,
): boolean {
  if (sameProjectContent(a, b)) return true;
  try {
    const before = world(a);
    const after = world(b);
    delete before["launches"];
    delete after["launches"];
    return JSON.stringify(ordered(before)) === JSON.stringify(ordered(after));
  } catch {
    return false;
  }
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

/** A finished room's World beside the creator's. `overlap`: both changed the Launches of one room. */
export function mergeFinishedWorld(
  before: ProjectContent | undefined,
  finished: string,
  creator: string,
): MergedDocument {
  const lists = (it?: ProjectContent) => JSON.stringify(world(it)["launches"] ?? {});
  const [base, mine] = [{ content: lists(before) }, lists(creator)];
  const { content, overlap } = mergeDocumentDraft("launches", base, lists(finished), mine);
  const next = copyWorldLaunches(finished, content === "{}" ? "{}" : `{"launches":${content}}`);
  return { ...mergeDocumentDraft("world", { content: before }, next, creator), overlap };
}

/**
 * Carry untouched world fields forward while retaining every local edit.
 * Launches are saved metadata, never drafts, so they always follow the saved world.
 */
export function rebaseWorldDraft(
  before: ProjectContent | undefined,
  after: ProjectContent | undefined,
  draft: ProjectContent | null,
): ProjectContent | null {
  return mergeDocumentDraft("world", { content: before }, after, draft).content;
}
