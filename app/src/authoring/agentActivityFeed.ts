/**
 * Compact grouping and presentation helpers for the inline Agent activity feed.
 * Distinguishes short tool steps from agent prose notes and collapses adjacent
 * duplicate tool steps into one row with a count badge.
 */

export interface ActivityFeedItem {
  readonly kind: "note" | "step";
  readonly text: string;
  readonly count: number;
}

const STEP_PREFIX =
  /^(?:Read|Write|Edit|Draw|Paint|Generate|Playtest|Run|Reserve|Update|Add|Configure|Propose|Inspect|List|Search|Check|Find|Build|Compile|Finish)\b/;

/** Classify a raw progress line as a short tool step or an agent prose note. */
export function isActivityStep(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 56 || trimmed.includes("\n")) return false;
  if (/[.!?]$/.test(trimmed) || trimmed.includes(" failed:")) return false;
  return STEP_PREFIX.test(trimmed);
}

/** Group consecutive identical tool steps while preserving every prose note in order. */
export function groupActivityFeed(notes: readonly string[]): ActivityFeedItem[] {
  const items: ActivityFeedItem[] = [];
  for (const raw of notes) {
    const text = raw.trim();
    if (!text) continue;
    const kind: ActivityFeedItem["kind"] = isActivityStep(text) ? "step" : "note";
    const last = items[items.length - 1];
    if (kind === "step" && last && last.kind === "step" && last.text === text) {
      items[items.length - 1] = { kind: "step", text, count: last.count + 1 };
    } else {
      items.push({ kind, text, count: 1 });
    }
  }
  return items;
}

/** Append the target resource/room number when present so repeated tool calls stay distinct. */
export function formatToolProgressLabel(
  baseLabel: string,
  input: Record<string, unknown> | undefined,
): string {
  if (!input) return baseLabel;
  const num =
    typeof input["room"] === "number"
      ? input["room"]
      : typeof input["num"] === "number"
        ? input["num"]
        : null;
  if (num !== null && Number.isInteger(num) && num >= 0 && num <= 255) {
    return `${baseLabel} ${num}`;
  }
  const id = typeof input["id"] === "string" ? input["id"].trim() : "";
  if (id && id.length <= 32) return `${baseLabel} ${id}`;
  return baseLabel;
}
