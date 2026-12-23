import {
  sameProjectContent,
  type ProjectChange,
  type ProjectContent,
} from "../../../../src/authoring/projectContent.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import { sameWorldGameContent } from "../../project/projectWorld.ts";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";

/**
 * What the creator reads while an unsaved edit is kept beside the game: `waiting` parts
 * changed in the game after the edit, `unmatched` edits come from a game no longer known.
 */
export function keptEditsNotice(waiting: readonly string[], unmatched: readonly string[]): string {
  const names = (keys: readonly string[]) =>
    new Intl.ListFormat("en", { type: "conjunction" }).format(
      keys.map((key) => documentLabel(key)),
    );
  const lines: string[] = [];
  if (waiting.length === 1)
    lines.push(
      `${names(waiting)} changed in the game after your unsaved edit. Your edit is kept and typing in ${names(waiting)} is paused. Download unsaved edits to read your edit.`,
    );
  else if (waiting.length)
    lines.push(
      `${names(waiting)} changed in the game after your unsaved edits. Your edits are kept and typing in those parts is paused. Download unsaved edits to read them.`,
    );
  if (unmatched.length === 1)
    lines.push(
      `${names(unmatched)} has an unsaved edit from an earlier version of the game. Update adds it to the game.`,
    );
  else if (unmatched.length)
    lines.push(
      `${names(unmatched)} have unsaved edits from an earlier version of the game. Update adds them to the game.`,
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
