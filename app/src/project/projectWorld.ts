import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";
import {
  readWorldLaunches,
  type Launch,
  type WorldLaunches,
} from "../../../src/authoring/launches.ts";
import { mergeDocumentDraft } from "./projectDocumentMerge.ts";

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

/** Every Launch under its room and id, and what each room opens with, so that each merges alone. */
function launchParts(content: ProjectContent | undefined): { readonly content: string } {
  const parts = Object.entries(readWorldLaunches(world(content)["launches"] ?? {})).flatMap(
    ([room, { selected, entries }]) => [
      [room, selected],
      ...entries.map((entry) => [`${room} ${entry.id}`, entry]),
    ],
  );
  return { content: JSON.stringify(Object.fromEntries(parts)) };
}

/**
 * The World with a finished room, beside what the creator changed since `before`. The plan keeps the
 * creator's entry where both changed it. The merge of unsaved edits passes over Launches, which are
 * saved with the game, so they merge here one by one. `undefined` where the creator has to decide:
 * both changed the same Launch or what a room opens with, gave two different Launches the same id,
 * or one side removed the Launch that a room now opens with.
 */
export function mergeFinishedWorld(
  before: ProjectContent | undefined,
  finished: string,
  creator: string,
): ProjectContent | null | undefined {
  const launchesOf = (content: ProjectContent = "{}") => copyWorldLaunches("{}", content);
  // Launches that the room left alone stay as the creator has them, also damaged ones.
  let saved = creator;
  if (launchesOf(finished) !== launchesOf(before)) {
    const theirs = launchParts(finished).content;
    const mine = launchParts(creator).content;
    const merged = mergeDocumentDraft("launches", launchParts(before), theirs, mine);
    if (merged.overlap) return undefined;
    const launches: WorldLaunches = {};
    const parts = JSON.parse(String(merged.content)) as Record<string, string | Launch>;
    for (const [key, part] of Object.entries(parts)) {
      const list = (launches[parseInt(key, 10)] ??= { entries: [] });
      if (typeof part === "string") list.selected = part;
      else list.entries.push(part);
    }
    try {
      readWorldLaunches(launches);
    } catch {
      return undefined;
    }
    saved = JSON.stringify(Object.keys(launches).length ? { launches } : {});
  }
  const next = copyWorldLaunches(finished, saved);
  return mergeDocumentDraft("world", { content: before }, next, creator).content;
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
