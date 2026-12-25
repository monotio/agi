const LETTER = /[\p{L}\p{N}]/u;

/** Case-insensitive subsequences: exact titles first, then whole words, then contiguous text. */
function score(title: string, query: string): number | null {
  const text = title.toLowerCase();
  if (text === query) return -3;
  const contiguous = text.indexOf(query);
  // "logic 2" means a named LOGIC 2 before LOGIC 20.
  for (let at = contiguous; at >= 0; at = text.indexOf(query, at + 1))
    if (!LETTER.test(text[at - 1] ?? "") && !LETTER.test(text[at + query.length] ?? ""))
      return -2 + at / (text.length + 1);
  if (contiguous >= 0) return -1 + contiguous / (text.length + 1);
  let position = -1;
  let gaps = 0;
  for (const character of query) {
    const next = text.indexOf(character, position + 1);
    if (next < 0) return null;
    gaps += next - position - 1;
    position = next;
  }
  return gaps;
}

export function fuzzyFilter<T>(
  entries: readonly T[],
  query: string,
  title: (entry: T) => string,
): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...entries];
  return entries
    .flatMap((entry, index) => {
      const rank = score(title(entry), normalized);
      return rank === null ? [] : [{ entry, index, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((match) => match.entry);
}
