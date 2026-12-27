/**
 * Combine two edits of one text, line by line. Used where the game and an unsaved edit both
 * changed a part and the text they both started from is at hand.
 */
import type { TextEdit } from "../../../src/logic/textEdit.ts";

/** The offset in `after` where its changes from `before` end: where the caret stands after a key. */
export function changeEnd(before: string, after: string): number {
  let end = after.length;
  for (let old = before.length; end > 0 && old > 0 && before[old - 1] === after[end - 1]; old--)
    end--;
  return end;
}

/** A run of base lines `[start, end)` that one side replaced with `lines`. */
interface Hunk {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

/** Above this many line pairs the comparison is not attempted and the texts count as clashing. */
const MAX_COMPARED = 4_000_000;

/** Lines with their endings, so a changed or missing ending is a changed line. */
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** What `side` changed in `base`, as hunks in base order. `undefined` when too long to compare. */
function changes(base: readonly string[], side: readonly string[]): Hunk[] | undefined {
  let head = 0;
  while (head < base.length && head < side.length && base[head] === side[head]) head++;
  let tail = 0;
  while (
    tail < base.length - head &&
    tail < side.length - head &&
    base[base.length - 1 - tail] === side[side.length - 1 - tail]
  )
    tail++;
  const rows = base.length - head - tail;
  const columns = side.length - head - tail;
  if (rows * columns > MAX_COMPARED) return undefined;
  // common[i][j]: the longest common subsequence of base[i..] and side[j..], between the ends.
  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--)
    for (let j = columns - 1; j >= 0; j--)
      common[i * width + j] =
        base[head + i] === side[head + j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && base[head + i] === side[head + j]) {
      i++;
      j++;
      continue;
    }
    const start = i;
    const from = j;
    while (
      (i < rows || j < columns) &&
      !(i < rows && j < columns && base[head + i] === side[head + j])
    )
      if (j < columns && (i === rows || common[i * width + j + 1]! >= common[(i + 1) * width + j]!))
        j++;
      else i++;
    hunks.push({ start: head + start, end: head + i, lines: side.slice(head + from, head + j) });
  }
  return hunks;
}

const sameHunk = (a: Hunk, b: Hunk): boolean =>
  a.start === b.start &&
  a.end === b.end &&
  a.lines.length === b.lines.length &&
  a.lines.every((line, index) => line === b.lines[index]);

/**
 * The text with both the game's and the draft's changes to `base`. `undefined` when they clash:
 * changed lines that overlap or touch, unless both sides made the same change.
 */
export function mergeText(base: string, game: string, draft: string): string | undefined {
  if (game === draft || draft === base) return game;
  if (game === base) return draft;
  const original = splitLines(base);
  const ours = changes(original, splitLines(draft));
  const theirs = changes(original, splitLines(game));
  if (ours === undefined || theirs === undefined) return undefined;
  const merged: string[] = [];
  let at = 0;
  let o = 0;
  let t = 0;
  while (o < ours.length || t < theirs.length) {
    const mine = ours[o];
    const other = theirs[t];
    let next: Hunk;
    if (mine !== undefined && other !== undefined && sameHunk(mine, other)) {
      next = mine;
      o++;
      t++;
    } else if (mine !== undefined && other !== undefined) {
      // Hunks that share a line or a boundary touch.
      if (mine.start <= other.end && other.start <= mine.end) return undefined;
      next = mine.start < other.start ? mine : other;
      if (next === mine) o++;
      else t++;
    } else {
      next = (mine ?? other)!;
      if (next === mine) o++;
      else t++;
    }
    // Line by line: a long text has more lines than one call takes as arguments.
    for (let line = at; line < next.start; line++) merged.push(original[line]!);
    for (const line of next.lines) merged.push(line);
    at = next.end;
  }
  for (let line = at; line < original.length; line++) merged.push(original[line]!);
  return merged.join("");
}

/** Minimal non-overlapping edits turning `before` into `after`, using the line comparison. */
export function textChanges(before: string, after: string): TextEdit[] {
  if (before === after) return [];
  const from = splitLines(before);
  const hunks = changes(from, splitLines(after));
  if (!hunks) return [{ start: 0, end: before.length, text: after }];
  let pos = 0;
  const at = [0, ...from.map((line) => (pos += line.length))];
  return hunks.map(({ start: a, end: b, lines }) => {
    const text = lines.join("");
    let start = at[a]!;
    let end = at[b]!;
    let head = 0;
    let tail = text.length;
    for (; start < end && head < tail && before[start] === text[head]; start++, head++);
    for (; start < end && head < tail && before[end - 1] === text[tail - 1]; end--, tail--);
    return { start, end, text: text.slice(head, tail) };
  });
}

/** Where `offset` lands after `edits`; `after` pushes an insertion at `offset` to its end. */
export function moveOffset(edits: readonly TextEdit[], offset: number, after = true): number {
  let shift = 0;
  for (const { start, end, text } of edits) {
    if (offset < start || (offset === start && start === end && (!after || text.startsWith("\n"))))
      break;
    if (offset < end || (offset === end && (!after || start === end)))
      return start + shift + (start === end ? text.length : 0);
    shift += text.length - (end - start);
  }
  return offset + shift;
}
