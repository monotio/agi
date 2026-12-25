/**
 * The PICTURE editor's own undo steps over picture source text. Pure: every
 * function returns a new history. A `begin`/`commit` gesture (a whole drag)
 * becomes one step; undo refuses, rather than overwrites, a text that is no
 * longer the one the history expects.
 */

/** A snapshot to return to, named by the edit that left it. */
interface HistoryStep {
  readonly label: string;
  readonly source: string;
}

export interface EditHistory {
  /** Oldest first; undo returns to the last one. */
  readonly past: readonly HistoryStep[];
  /** The text the document holds as far as the history knows. */
  readonly current: string;
  /** An open gesture: its label and the text it started from. */
  readonly gesture?: HistoryStep;
  /** The most steps `past` keeps; older ones are dropped. */
  readonly limit: number;
  /** Whether a step was ever added, also one that undo took back. */
  readonly edited: boolean;
}

export type HistoryResult =
  | { readonly ok: true; readonly history: EditHistory; readonly source: string }
  | { readonly ok: false; readonly reason: string };

/** The most steps kept. */
const DEFAULT_HISTORY_LIMIT = 200;

export function createHistory(source: string, limit = DEFAULT_HISTORY_LIMIT): EditHistory {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be >= 1`);
  return { past: [], current: source, limit, edited: false };
}

/** The history without its open gesture. */
const settle = ({ past, current, limit, edited }: EditHistory): EditHistory => ({
  past,
  current,
  limit,
  edited,
});

function push(history: EditHistory, step: HistoryStep, current: string): EditHistory {
  const { limit } = history;
  return { past: [...history.past, step].slice(-limit), current, limit, edited: true };
}

const stale = (history: EditHistory, actual: string, action: string): HistoryResult | null =>
  actual === history.current
    ? null
    : {
        ok: false,
        reason: `the picture changed outside the edit history; ${action} would overwrite that change`,
      };

/**
 * Record an edit from `before` to `after`. Inside a gesture it only advances
 * `current`; otherwise it adds one undo step. Refused when
 * `before` is not the text the history expects.
 */
export function record(
  history: EditHistory,
  label: string,
  before: string,
  after: string,
): HistoryResult {
  const refusal = stale(history, before, "recording this edit");
  if (refusal) return refusal;
  if (after === before) return { ok: true, history, source: after };
  if (history.gesture) return { ok: true, history: { ...history, current: after }, source: after };
  return { ok: true, history: push(history, { label, source: before }, after), source: after };
}

/** Open a gesture whose edits undo as one step; an open gesture is committed first. */
export function begin(history: EditHistory, label: string): EditHistory {
  const base = commit(history);
  return { ...base, gesture: { label, source: base.current } };
}

/** Close the open gesture: one step when it changed the text, none otherwise. */
export function commit(history: EditHistory): EditHistory {
  const { gesture } = history;
  if (!gesture) return history;
  if (gesture.source === history.current) return settle(history);
  return push(history, gesture, history.current);
}

/** Step back. `actual` is the document's text now; it must equal `current`. */
export function undo(history: EditHistory, actual: string): HistoryResult {
  if (history.gesture) return { ok: false, reason: "an edit is in progress; commit it first" };
  const refusal = stale(history, actual, "undo");
  if (refusal) return refusal;
  const step = history.past[history.past.length - 1];
  if (!step) return { ok: false, reason: "nothing to undo" };
  return {
    ok: true,
    history: { ...history, past: history.past.slice(0, -1), current: step.source },
    source: step.source,
  };
}

/** Abandon the open gesture (an aborted drag): back to the text it started from. */
export function cancel(history: EditHistory, actual: string): HistoryResult {
  const { gesture } = history;
  if (!gesture) return { ok: false, reason: "no edit is in progress" };
  const refusal = stale(history, actual, "cancelling");
  if (refusal) return refusal;
  return {
    ok: true,
    history: settle({ ...history, current: gesture.source }),
    source: gesture.source,
  };
}
