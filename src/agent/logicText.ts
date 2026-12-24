import { AssemblerError, analyzeLogicSyntax } from "../logic/syntax.ts";

/** Typographic conveniences for newly authored source; the assembler stays byte-exact. */
const PUNCTUATION: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201c": '\\"',
  "\u201d": '\\"',
  "\u2013": "-",
  "\u2014": "--",
  "\u2026": "...",
};

export function normalizeAuthoredLogic(source: string): {
  source: string;
  adjustments: string[];
} {
  const changes = new Set<string>();
  // Match comments before literals so quotes in comments cannot start a string.
  // Escaped characters stay intact, including byte escapes from disassembly.
  const normalized = source.replace(/\/\/[^\n]*|"(?:\\[^\n]|[^"\\\n])*"/g, (token) => {
    if (token.startsWith("//")) return token;
    if (/\(\+\d+\)/.test(token)) {
      changes.add(
        "Warning: non-diegetic score indicator '(+N)' detected in message; score belongs in v3, not modal dialogs.",
      );
    }
    return token.replace(/\\[^\n]|[\u2018\u2019\u201c\u201d\u2013\u2014\u2026]/g, (char) => {
      const replacement = PUNCTUATION[char];
      if (replacement === undefined) return char;
      changes.add(
        `Converted U+${char.charCodeAt(0).toString(16).toUpperCase()} to ${JSON.stringify(replacement)} in authored text.`,
      );
      return replacement;
    });
  });
  return { source: normalized, adjustments: [...changes] };
}

/** Problems past this many add length and no new information. */
const MAX_PROBLEMS = 20;

/**
 * Every problem in a refused LOGIC, in the order the compiler meets them. Each faulty command is
 * blanked and the rest compiled again, so every message is the compiler's own. A mistake in the
 * block structure ends the list, because what follows it would be a guess.
 */
export function logicProblems(source: string, compile: (source: string) => unknown): unknown[] {
  const problems = new Map<string, unknown>();
  let text = source;
  while (problems.size < MAX_PROBLEMS) {
    try {
      compile(text);
      break;
    } catch (error) {
      if (!(error instanceof AssemblerError)) return [...problems.values(), error];
      const message = error.message.slice(`${error.line}:${error.col}: `.length);
      const repeated = problems.has(message);
      if (!repeated) problems.set(message, error);
      const next = withoutProblem(text, error);
      if (next === null) break;
      text = next;
    }
  }
  return [...problems.values()];
}

/** The source with the command at an error blanked; null when no single command is at fault. */
function withoutProblem(source: string, error: AssemblerError): string | null {
  const { tokens } = analyzeLogicSyntax(source);
  const at = tokens.findIndex((token) => token.line === error.line && token.col === error.col);
  if (at < 0) return null;
  const replace = (start: number, end: number, text: string) =>
    source.slice(0, start) +
    text +
    source.slice(start + text.length, end).replace(/[^\n]/g, " ") +
    source.slice(end);
  const wrong = tokens[at]!;
  if (wrong.type === "string" && error.message.includes(": word '"))
    return replace(wrong.start, wrong.end, '"*"');
  const boundary = (index: number) => ["{", "}", ";", ":"].includes(tokens[index]!.text);
  let first = at;
  while (first > 0 && !boundary(first - 1)) first--;
  let last = at;
  while (last < tokens.length && !boundary(last)) last++;
  const end = tokens[last];
  if (tokens[first]!.type !== "ident" || !end) return null;
  if (tokens[first]!.text === "if")
    return end.text === "{" ? replace(tokens[first + 1]!.start, end.start, "(f0)") : null;
  return end.text === ";" && tokens[first]!.text !== "else"
    ? replace(tokens[first]!.start, end.end, "")
    : null;
}
