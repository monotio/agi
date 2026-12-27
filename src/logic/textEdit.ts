/** UTF-16 offset edits applied cleanly against one source snapshot. */
export interface TextEdit {
  /** UTF-16 half-open span in the ORIGINAL text; start === end inserts. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SplicedText {
  readonly text: string;
  /** Where each edit landed in the NEW text, in text order. */
  readonly spans: readonly { readonly start: number; readonly end: number }[];
}

/** Apply non-overlapping edits; throws when spans overlap or lie out of range. */
export function spliceText(source: string, edits: readonly TextEdit[]): SplicedText {
  const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 0; i < ordered.length; i++) {
    const edit = ordered[i]!;
    if (!(edit.start >= 0 && edit.end <= source.length && edit.start <= edit.end))
      throw new Error("Edit span out of range.");
    if (i > 0 && edit.start < ordered[i - 1]!.end) throw new Error("Edit spans overlap.");
  }
  let text = "";
  let cursor = 0;
  const spans: { start: number; end: number }[] = [];
  for (const edit of ordered) {
    text += source.slice(cursor, edit.start) + edit.text;
    spans.push({ start: text.length - edit.text.length, end: text.length });
    cursor = edit.end;
  }
  text += source.slice(cursor);
  return { text, spans };
}
