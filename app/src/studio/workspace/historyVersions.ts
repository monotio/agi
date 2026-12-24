/** What each saved version says about itself in History, read from what it already stores. */
import type { ProjectHistoryCommit } from "../../../../src/authoring/projectHistoryData.ts";
import { documentLabel, type NumberedLabelContext } from "../../../../src/logic/numberedLabels.ts";

type SavedVersion = Pick<ProjectHistoryCommit, "id" | "parent" | "label" | "changed" | "time">;

/** Versions saved while editing all store one of these labels, so their parts name them. */
const EDITING_LABELS = ["Update game", "Update"];
const KINDS = ["logic", "picture", "view", "sound", "words", "inventory", "bindings", "tests"];
/** These change along with a sound or a room, which then stands for them. */
const COMPANIONS = ["music", "world"];
const LONGEST_LIST = 3;
const list = new Intl.ListFormat("en", { type: "conjunction" });

function rank(key: string): number {
  const [kind, num] = key.split(":");
  const index = KINDS.indexOf(kind!);
  return (index < 0 ? KINDS.length : index) * 1000 + Number(num ?? 0);
}

/** Newest first. `parts` stays empty when the title already says what changed. */
export function historyVersions(commits: readonly SavedVersion[], context: NumberedLabelContext) {
  const names: Record<string, string> = {};
  const listed = (keys: readonly string[]) => {
    const sorted = [...keys].sort((a, b) => rank(a) - rank(b));
    const shown = sorted.length > LONGEST_LIST ? sorted.slice(0, LONGEST_LIST - 1) : sorted;
    const labels = shown.map((key) => (names[key] ??= documentLabel(key, context)));
    if (shown.length < sorted.length) labels.push(`${sorted.length - shown.length} more`);
    return list.format(labels);
  };
  return [...commits].reverse().map(({ id, parent, label, changed, time }) => {
    const documents = changed.filter((key) => !key.startsWith("attachment:"));
    const main = documents.filter((key) => !COMPANIONS.includes(key));
    const editing = EDITING_LABELS.includes(label);
    // The first version is the whole game: every part would count as changed.
    const parts = parent === null ? "" : listed(main.length || !editing ? main : documents);
    return editing && parts
      ? { id, title: parts, parts: "", time }
      : { id, title: label, parts, time };
  });
}
