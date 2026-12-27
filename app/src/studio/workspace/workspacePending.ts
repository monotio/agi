import {
  sameProjectContent,
  type ProjectChange,
  type ProjectContent,
} from "../../../../src/authoring/projectContent.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import { sameWorldGameContent } from "../../project/projectDocumentMerge.ts";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";

/**
 * What the creator reads about edits the game also touched: `waiting` parts have two versions
 * to choose between, `overlapping` documents were merged with the creator's entries kept. For
 * the `unknown` ones among the waiting parts the app only knows that the versions differ. In
 * `combined` text parts the edit and the game's change now stand together.
 */
export function keptEditsNotice(
  waiting: readonly string[],
  overlapping: readonly string[],
  unknown: readonly string[] = [],
  combined: readonly string[] = [],
): string {
  const names = (keys: readonly string[]) =>
    new Intl.ListFormat("en", { type: "conjunction" }).format(
      keys.map((key) => documentLabel(key)),
    );
  const edits = (keys: readonly string[]) => (keys.length === 1 ? "edit" : "edits");
  const changed = waiting.filter((key) => !unknown.includes(key));
  const differing = waiting.filter((key) => unknown.includes(key));
  const lines: string[] = [];
  if (changed.length)
    lines.push(`${names(changed)} changed in the game after your unsaved ${edits(changed)}.`);
  if (differing.length)
    lines.push(
      `${names(differing)} ${differing.length === 1 ? "has" : "each have"} two versions: the game's and your unsaved edit.`,
    );
  if (waiting.length)
    lines.push(waiting.length === 1 ? "Choose the version to keep." : "Choose a version for each.");
  if (overlapping.length)
    lines.push(
      `${names(overlapping)} changed in the game and in your unsaved ${edits(overlapping)}. Your version is kept where the two differ.`,
    );
  if (combined.length)
    lines.push(
      `Your ${edits(combined)} to ${names(combined)} ${combined.length === 1 ? "was" : "were"} combined with the game's ${combined.length === 1 ? "change" : "changes"}.`,
    );
  return lines.join(" ");
}

/** Reuse unchanged draft comparisons and metadata until the accepted image changes. */
export function createWorkspacePending(partKeys: (change: ProjectChange) => readonly string[]) {
  let previous: ProjectSnapshot | undefined;
  let compared: Record<string, { content: ProjectContent | null; pending: boolean }> = {};
  let derived: Record<string, { content: ProjectContent | null; keys: readonly string[] }> = {};
  function align(snapshot: ProjectSnapshot | undefined): void {
    if (snapshot === previous) return;
    previous = snapshot;
    compared = {};
    derived = {};
  }
  return {
    changes(snapshot: ProjectSnapshot | undefined, edits: readonly ProjectChange[]) {
      align(snapshot);
      return edits.filter((edit) => {
        let cached = compared[edit.key];
        if (!cached || cached.content !== edit.content) {
          cached = {
            content: edit.content,
            pending: !(edit.key === "world" ? sameWorldGameContent : sameProjectContent)(
              snapshot?.read(edit.key)?.content,
              edit.content,
            ),
          };
          compared[edit.key] = cached;
        }
        return cached.pending;
      });
    },
    parts(snapshot: ProjectSnapshot | undefined, changes: readonly ProjectChange[]) {
      align(snapshot);
      const parts = new Set<string>();
      for (const change of changes) {
        let cached = derived[change.key];
        if (!cached || cached.content !== change.content) {
          cached = { content: change.content, keys: partKeys(change) };
          derived[change.key] = cached;
        }
        for (const key of cached.keys) parts.add(key);
      }
      if (!parts.size && changes.length) parts.add(changes[0]!.key);
      return [...parts];
    },
  };
}
