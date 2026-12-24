/** What a shared component is for: the first sentence of the comment its file opens with. */
export function componentPurpose(source: string): string | undefined {
  const comment = /^\/\*\*([\s\S]*?)\*\//m.exec(source)?.[1]?.replace(/\s*\n \*\s*/g, " ");
  return comment && /^.*?\.(?=\s|$)/.exec(comment.trim())?.[0];
}
