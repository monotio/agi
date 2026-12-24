/** Titles and wordless replies store the first letters of a request. Readers get its sentence. */
import { chatTitle, personWords } from "../../../src/agent/chats.ts";

export function withWholeSentence(text: string, request: string | undefined): string {
  const line = personWords(request ?? "")
    .trim()
    .split(/\n/)[0]!
    .trimEnd();
  const cut = chatTitle(line);
  if (line.length <= cut.length || !text.includes(cut)) return text;
  const end = /[.!?](?=\s|$)/.exec(line.slice(cut.length - 1));
  const sentence = end ? line.slice(0, cut.length + end.index) : line;
  return text.includes(sentence) ? text : text.replace(cut, () => sentence);
}
