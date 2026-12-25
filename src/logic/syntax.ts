/**
 * AGI logic source syntax: strict lexing and parsing for the assembler's
 * source language (documented in assembler.ts). Produces tokens and the
 * statement tree; lowering and bytecode emission live in assembler.ts.
 */

import {
  actionSpec,
  commandNames,
  conditionSpec,
  knownCommand,
  OPERANDS,
  type OperandKind,
} from "./opcodes.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import { closestSpelling } from "./spelling.ts";
import { systemBindings, type SystemBinding } from "./systemNames.ts";

/** Where a mistake sits: the first position to change, and the text to mark. */
export type SourcePlace = Pick<Token, "line" | "col" | "start" | "end">;

/** What an editor can offer beside the message. */
export interface MistakeHelp {
  /** One edit that carries out the advice. */
  readonly fix?: { readonly start: number; readonly end: number; readonly text: string };
  /** A name with no definition; `kind` is known where the operand is a flag or variable. */
  readonly unknown?: { readonly name: string; readonly kind?: "f" | "v" };
}

/** The line leads every message, so it reads the same in a list, a hint and a tool result. */
export function atLine(line: number, detail: string): string {
  return `Line ${line}: ${detail}`;
}

export class AssemblerError extends Error {
  /** The message without its line. */
  readonly detail: string;
  readonly line: number;
  readonly col: number;
  readonly start: number;
  readonly end: number;
  readonly help: MistakeHelp;

  constructor(detail: string, place: SourcePlace, help: MistakeHelp = {}) {
    super(atLine(place.line, detail));
    this.name = "AssemblerError";
    this.detail = detail;
    this.line = place.line;
    this.col = place.col;
    this.start = place.start;
    this.end = place.end;
    this.help = help;
  }
}

/** The edit that writes `text` over the marked place. */
function rewrite({ start, end }: SourcePlace, text: string): MistakeHelp {
  return { fix: { start, end, text } };
}

/** An error as the plain entry that editors and language clients list. */
export function mistake(error: AssemblerError) {
  const { message, start, end, line, col, help } = error;
  return { message, start, end, line, col, ...help };
}

// Application work ceilings, not interpreter format limits. Bound both parsing
// and strict lowering before allocating expanded condition trees.
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_TOKENS = 100_000;
export const MAX_DEPTH = 128;

// ---------- Lexer ----------

type TokenType = "ident" | "number" | "string" | "punct" | "directive" | "invalid" | "eof";

export interface Token {
  readonly type: TokenType;
  readonly text: string;
  readonly line: number;
  readonly col: number;
  readonly start: number;
  readonly end: number;
}

export const MAX_DIAGNOSTICS = 100;

function recordError(errors: AssemblerError[], error: AssemblerError): void {
  if (errors.length >= MAX_DIAGNOSTICS)
    throw new AssemblerError("analysis diagnostic limit exceeded", error);
  errors.push(error);
}

/** Advice for what people try that LOGIC spells another way, and its spelling where that is one edit. */
const ADVICE: Readonly<Record<string, readonly [detail: string, text?: string]>> = {
  while: ["LOGIC has no while. It runs again every cycle, so use if."],
  for: ["LOGIC has no for. It runs again every cycle, so use if and count with a variable."],
  and: ["Use && for and.", "&&"],
  "&": ["Use && for and.", "&&"],
  or: ["Use || for or.", "||"],
  "|": ["Use || for or.", "||"],
  not: ["Use ! for not, such as !isset(f30).", "!"],
  "=<": ["Write <= here.", "<="],
  "=>": ["Write >= here.", ">="],
  "*/": ["This */ has no matching /*. Remove it.", ""],
  "+": ["Write v30 += 5 to add to a variable."],
  "-": ["Write v30 -= 5 to take away from a variable."],
  "*": ["Write v30 *= 5 to multiply a variable."],
  "/": ["Write v30 /= 5 to divide a variable."],
  "*v30": [
    "Use lindirectn(v30, 5) to change the variable that v30 points to, or rindirect(v31, v30) to read it.",
  ],
};

function advice(tried: string, place: SourcePlace): AssemblerError | undefined {
  if (!Object.hasOwn(ADVICE, tried)) return undefined;
  const [detail, text] = ADVICE[tried]!;
  return new AssemblerError(detail, place, text === undefined ? {} : rewrite(place, text));
}

/** The marks that change a variable, and the action each one writes. */
const CHANGES: Readonly<Record<string, string>> = {
  "=": "assign",
  "++": "increment",
  "--": "decrement",
  "+=": "add",
  "-=": "sub",
  "*=": "mul",
  "/=": "div",
};

export function changesVariable(tok: Token | undefined): boolean {
  return tok?.type === "punct" && Object.hasOwn(CHANGES, tok.text);
}

function lineEnd(source: string, from: number): number {
  const end = source.indexOf("\n", from);
  return end < 0 ? source.length : source[end - 1] === "\r" ? end - 1 : end;
}

/** Where the comment at `at` ends, if one starts there. Block comments nest; an unclosed one has no end. */
function commentEnd(source: string, at: number): number | undefined {
  if (source[at] === "[" || source.startsWith("//", at)) return lineEnd(source, at);
  if (!source.startsWith("/*", at)) return undefined;
  const marks = /\/\*|\*\//g;
  marks.lastIndex = at;
  let depth = 0;
  for (let mark = marks.exec(source); mark; mark = marks.exec(source)) {
    depth += mark[0] === "/*" ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return Infinity;
}

/** The comments, and the # lines that read as comments, in the space between two tokens. */
export function commentsBetween(source: string, from: number, to: number) {
  const comments: { readonly start: number; readonly end: number }[] = [];
  for (let at = from; at < to; at++) {
    const end = source[at] === "#" ? lineEnd(source, at) : commentEnd(source, at);
    if (end === undefined) continue;
    comments.push({ start: at, end: Math.min(end, to) });
    at = end - 1;
  }
  return comments;
}

/** `includes` collects the lines that ask for another file; the caller decides how much they matter. */
function lex(source: string, errors?: AssemblerError[], includes?: AssemblerError[]): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const col = () => i - lineStart + 1;
  let tokenStart = 0;
  const append = (token: Omit<Token, "start" | "end">): void => {
    const place = {
      ...token,
      start: token.type === "eof" ? i : tokenStart,
      end: token.type === "punct" ? i + token.text.length : i,
    };
    if (tokens.length >= MAX_TOKENS) throw new AssemblerError("token limit exceeded", place);
    tokens.push(place);
  };
  /** `length` characters of the current line, from the cursor. */
  const here = (length: number): SourcePlace => ({
    line,
    col: col(),
    start: i,
    end: i + length,
  });

  while (i < source.length) {
    tokenStart = i;
    const tokenLine = line;
    const tokenCol = col();
    try {
      const ch = source[i]!;
      if (ch === "\n") {
        line++;
        i++;
        lineStart = i;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r") {
        i++;
        continue;
      }
      const comment = commentEnd(source, i);
      if (comment !== undefined) {
        const opening = here(2);
        for (; i < Math.min(comment, source.length); i++)
          if (source[i] === "\n") {
            line++;
            lineStart = i + 1;
          }
        if (comment > source.length)
          throw new AssemblerError(
            "This /* has no matching */. Add */ where the comment ends.",
            opening,
          );
        continue;
      }
      if (ch === "#") {
        const start = i;
        const c = col();
        i++;
        while (i < source.length && /[a-zA-Z]/.test(source[i]!)) i++;
        const dir = source.slice(start, i);
        if (dir === "#message" || dir === "#define") {
          append({ type: "directive", text: dir, line, col: c });
          continue;
        }
        while (i < source.length && source[i] !== "\n") i++;
        if (dir === "#include") {
          const file = /"([^"]+)"/.exec(source.slice(start, i))?.[1] ?? "that file";
          includes?.push(
            new AssemblerError(
              `LOGIC cannot read other files. Copy the lines of ${file} here, then remove this line.`,
              { line, col: c, start, end: lineEnd(source, start) },
            ),
          );
        }
        continue;
      }
      if (ch === '"') {
        const c = col();
        const opening = here(lineEnd(source, i) - i);
        const unclosed = 'Add " where this text ends.';
        i++;
        let text = "";
        for (;;) {
          if (i >= source.length || source[i] === "\n") throw new AssemblerError(unclosed, opening);
          const s = source[i]!;
          if (s === '"') break;
          if (s !== "\\") {
            text += s;
            i++;
            continue;
          }
          const esc = source[i + 1];
          if (esc === undefined) throw new AssemblerError(unclosed, opening);
          if (esc === "n") text += "\n";
          else if (esc === "r") text += "\r";
          else if (esc === "\\") text += "\\";
          else if (esc === '"') text += '"';
          else if (esc === "x") {
            const hex = source.slice(i + 2, i + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
              throw new AssemblerError("\\x needs two hex digits, such as \\x2a.", here(2));
            }
            text += String.fromCharCode(parseInt(hex, 16));
            i += 2;
          } else {
            throw new AssemblerError(
              `\\${esc} has no meaning in text. Write \\\\ for a backslash, or \\n for a new line.`,
              here(2),
              { fix: { start: i, end: i + 1, text: "\\\\" } },
            );
          }
          i += 2;
        }
        i++;
        append({ type: "string", text, line, col: c });
        continue;
      }
      if (/[0-9]/.test(ch)) {
        const start = i;
        const c = col();
        while (i < source.length && /[0-9]/.test(source[i]!)) i++;
        append({ type: "number", text: source.slice(start, i), line, col: c });
        continue;
      }
      if (/[a-zA-Z_.]/.test(ch)) {
        const start = i;
        const c = col();
        while (i < source.length && /[a-zA-Z0-9_.]/.test(source[i]!)) i++;
        append({ type: "ident", text: source.slice(start, i), line, col: c });
        continue;
      }
      const pair = source.slice(i, i + 2);
      const foreign = Object.hasOwn(ADVICE, pair);
      const mark =
        ["&&", "||", "==", "!=", "<=", ">="].includes(pair) || Object.hasOwn(CHANGES, pair)
          ? pair
          : ch;
      if (!foreign && (mark.length === 2 || "(){};:,!<>=".includes(ch))) {
        append({ type: "punct", text: mark, line, col: col() });
        i += mark.length;
        continue;
      }
      const quoted = /^[“”„‘’'][^“”„‘’'"\n]*[“”‘’']/.exec(source.slice(i, lineEnd(source, i)))?.[0];
      if (quoted) {
        const text = `"${quoted.slice(1, -1)}"`;
        const place = here(quoted.length);
        i += quoted.length;
        const help = rewrite(place, text);
        throw new AssemblerError(`Put text in straight double quotes: ${text}.`, place, help);
      }
      const place = here(foreign ? pair.length : /^[^]/u.exec(pair)![0].length);
      i = place.end;
      // With no value before it, a * goes through a variable to another one.
      const through = ch === "*" && (tokens.at(-1)?.type ?? "punct") === "punct";
      throw (
        advice(foreign ? pair : through ? "*v30" : ch, place) ??
        new AssemblerError(
          `${source.slice(place.start, i)} has no meaning here. Remove it, or put it inside quotes.`,
          place,
        )
      );
    } catch (error) {
      if (!errors || !(error instanceof AssemblerError) || tokens.length >= MAX_TOKENS) throw error;
      recordError(errors, error);
      i = Math.max(i, tokenStart + 1);
      if (source[tokenStart] === '"') {
        // A malformed literal stays one invalid token, ending before a new
        // line. Never reinterpret its contents as executable statements.
        while (i < source.length && source[i] !== "\n") {
          const ch = source[i++];
          if (ch === '"') break;
          if (ch === "\\" && i < source.length && source[i] !== "\n") i++;
        }
      }
      tokens.push({
        type: "invalid",
        text: source.slice(tokenStart, i),
        start: tokenStart,
        end: i,
        line: tokenLine,
        col: tokenCol,
      });
    }
  }
  append({ type: "eof", text: "", line, col: col() });
  return tokens;
}

// ---------- AST ----------

export type Ref =
  /** A number literal keeps its token, so a byte operand out of range reports where it was written. */
  | { kind: "num"; value: number; tok?: Token }
  | { kind: "v" | "f" | "o" | "i" | "m" | "s" | "w" | "c"; index: number; tok?: Token }
  | { kind: "str"; text: string; tok?: Token };

export type TestExpr =
  | { type: "cond"; name: string; args: Ref[]; tok: Token; end?: number }
  | { type: "not"; inner: TestExpr }
  | { type: "and"; parts: TestExpr[] }
  | { type: "or"; parts: TestExpr[] }
  /** Parentheses the author put around a single literal: emit 0xfc markers. */
  | { type: "group"; inner: TestExpr };

type StmtBody =
  | { type: "action"; name: string; args: Ref[]; tok: Token }
  | { type: "return" }
  | { type: "goto"; label: string; tok: Token }
  | { type: "label"; name: string; tok: Token }
  | { type: "if"; test: TestExpr; then: Stmt[]; else_: Stmt[] | null };

export type Stmt = StmtBody & {
  readonly tok: Token;
  readonly end: number;
  readonly statementId: number;
};

interface NamedDefinition {
  readonly kind: "define" | "label";
  readonly name: string;
  readonly start: number;
  readonly end: number;
}
interface NamedReference extends NamedDefinition {
  readonly definitionStart?: number;
}

// ---------- Parser ----------

export const BYTE_RANGE = "This number is too high. Use 0 to 255.";
const WORD_RANGE = "This number is too high. Use 0 to 65535.";
const CONDITION_NEEDED = "Write a condition here, such as isset(f30) or v30 == 5.";
export const MESSAGE_RANGE = "Message numbers go from 1 to 255.";

/** A token as the author sees it, short enough for one line. */
function shown(tok: Token): string {
  const text = tok.text.length > 24 ? `${tok.text.slice(0, 24)}…` : tok.text;
  return tok.type === "string" ? `"${text}"` : tok.type === "punct" ? `the ${text}` : text;
}

class Parser {
  private pos = 0;
  private depth = 0;
  private nextStatementId = 0;

  private enter(tok: Token): void {
    if (++this.depth > MAX_DEPTH) {
      throw new AssemblerError("syntax nesting limit exceeded", tok);
    }
  }
  readonly defines = new Map<string, Ref>();
  /** Declared message slots; `null` is an explicitly absent slot. */
  readonly explicitMessages = new Map<number, string | null>();
  /** The program in source order; labels are statements that emit no bytes. */
  readonly program: Stmt[] = [];
  readonly labels = new Set<string>();
  readonly definitions: NamedDefinition[] = [];
  readonly references: NamedReference[] = [];
  private defineStarts = new Map<string, number>();
  private labelStarts = new Map<string, number>();

  private addDefinition(kind: NamedDefinition["kind"], token: Token): void {
    this.definitions.push({ kind, name: token.text, start: token.start, end: token.end });
    (kind === "define" ? this.defineStarts : this.labelStarts).set(token.text, token.start);
  }

  private reference(kind: NamedDefinition["kind"], token: Token): void {
    const definitionStart = kind === "define" ? this.defineStarts.get(token.text) : undefined;
    this.references.push({
      kind,
      name: token.text,
      start: token.start,
      end: token.end,
      ...(definitionStart === undefined ? {} : { definitionStart }),
    });
  }

  resolvedReferences(): NamedReference[] {
    return this.references
      .map((reference) => {
        const definitionStart =
          reference.kind === "label"
            ? this.labelStarts.get(reference.name)
            : reference.definitionStart;
        return { ...reference, ...(definitionStart === undefined ? {} : { definitionStart }) };
      })
      .sort((left, right) => left.start - right.start);
  }

  private readonly source: string;

  private readonly tokens: Token[];

  private readonly errors: AssemblerError[] | undefined;

  private readonly builtins: Readonly<Record<string, SystemBinding>>;

  /** With a profile, a command this interpreter lacks is a mistake where it stands. */
  private readonly profile: AgiProfile | undefined;

  constructor(
    source: string,
    tokens: Token[],
    errors?: AssemblerError[],
    builtins = systemBindings(),
    profile?: AgiProfile,
  ) {
    this.source = source;
    this.builtins = builtins;
    this.tokens = tokens;
    this.errors = errors;
    this.profile = profile;
  }

  private peek(): Token {
    return this.tokens[Math.min(this.pos, this.tokens.length - 1)]!;
  }

  private next(): Token {
    const token = this.peek();
    if (token.type !== "eof") this.pos++;
    return token;
  }

  private is(text: string, tok = this.peek()): boolean {
    return tok.type === "punct" && tok.text === text;
  }

  private expect(type: TokenType, detail: string): Token {
    const tok = this.peek();
    if (tok.type !== type) throw new AssemblerError(detail, this.gap().place);
    return this.next();
  }

  /** The place where something is missing, in words that fit after "Add ;". */
  private gap(): { readonly place: Token; readonly where: string } {
    const got = this.peek();
    const before = this.tokens[this.pos - 1];
    if (!before || (got.line === before.line && got.type !== "eof"))
      return { place: got, where: `before ${shown(got)}` };
    // The next token belongs to a later line, so the mistake is on this one.
    return { place: got.line === before.line ? got : before, where: "at the end of this line" };
  }

  /** Take one punctuation mark, or say where to add it. */
  private mark(text: "(" | ")" | ";" | ","): void {
    if (this.is(text)) {
      this.next();
      return;
    }
    const got = this.peek();
    if (text === ";" && this.is(")")) throw this.unmatched(got);
    if (text === ")" && got.type === "ident" && /^(and|or)$/.test(got.text))
      throw advice(got.text, got)!;
    const before = this.tokens[this.pos - 1]!;
    const { place, where } = this.gap();
    const error = new AssemblerError(
      `Add ${text} ${text === "(" ? `after ${shown(before)}` : where}.`,
      place,
      { fix: { start: before.end, end: before.end, text } },
    );
    // A forgotten ; leaves the next statement whole, so analysis reads on from there.
    if (text !== ";" || !this.errors || got.type === "invalid") throw error;
    recordError(this.errors, error);
  }

  private unmatched(tok: Token): AssemblerError {
    const why = tok.text === ";" ? "is extra" : `has no matching ${tok.text === ")" ? "(" : "{"}`;
    return new AssemblerError(`This ${tok.text} ${why}. Remove it.`, tok, rewrite(tok, ""));
  }

  /** One text in several pairs of quotes, as other tools let a long one run over lines. */
  private oneText(): void {
    const first = this.tokens[this.pos - 1]!;
    if (first.type !== "string" || this.peek().type !== "string") return;
    const parts = [first];
    while (this.peek().type === "string") parts.push(this.next());
    const place = { ...first, end: parts.at(-1)!.end };
    const text = parts.map(({ start, end }) => this.source.slice(start + 1, end - 1)).join("");
    const help = rewrite(place, `"${text}"`);
    const error = new AssemblerError("Put this text in one pair of quotes.", place, help);
    if (!this.errors) throw error;
    recordError(this.errors, error);
  }

  parseProgram(): void {
    while (this.peek().type !== "eof") this.parseEntry(this.program, false);
  }

  private parseEntry(out: Stmt[], inBlock: boolean): void {
    const { type, text } = this.peek();
    const else_ = type === "ident" && text === "else";
    if (this.errors?.length && (else_ || (!inBlock && this.is("}")))) {
      // After a mistake, an else or } may have lost its if, so it is no mistake of its own.
      this.next();
      if (else_ && this.is("{")) this.next();
      return;
    }
    const start = this.pos;
    const depth = this.depth;
    try {
      if (type === "directive") this.parseDirective();
      else out.push(this.parseLabel() ?? this.parseStmt());
    } catch (error) {
      if (!this.errors || !(error instanceof AssemblerError)) throw error;
      this.report(error);
      this.depth = depth;
      // Resume at a statement boundary, preserving the closing brace for
      // parseBlock. Every recovery either advances or reaches EOF.
      while (
        this.peek().type !== "eof" &&
        this.peek().line <= error.line &&
        this.peek().text !== ";" &&
        this.peek().text !== "}"
      )
        this.next();
      if (this.peek().text === ";" || (!inBlock && this.peek().text === "}")) this.next();
      if (this.pos === start && this.peek().type !== "eof") this.next();
    }
  }

  /** Where the lexer could not read the text, its explanation is the only one. */
  private report(error: AssemblerError): void {
    const last = this.peek().line;
    if (
      !this.tokens.some(
        ({ type, line }) => type === "invalid" && line >= error.line && line <= last,
      )
    )
      recordError(this.errors!, error);
  }

  /** A `name:` label, at any nesting depth; null when the next token is not one. */
  private parseLabel(): Stmt | null {
    const tok = this.peek();
    if (tok.type !== "ident" || this.tokens[this.pos + 1]?.text !== ":") return null;
    this.next();
    this.next();
    if (this.labels.has(tok.text)) {
      throw new AssemblerError(
        `Another label is named ${tok.text}. Give this one a different name.`,
        tok,
      );
    }
    this.labels.add(tok.text);
    this.addDefinition("label", tok);
    return {
      type: "label",
      name: tok.text,
      tok,
      end: this.tokens[this.pos - 1]!.end,
      statementId: this.nextStatementId++,
    };
  }

  private parseDirective(): void {
    const dir = this.next();
    if (dir.text === "#message") {
      const num = this.expect(
        "number",
        '#message needs a number first, such as #message 1 "Hello".',
      );
      // No text at all declares an ABSENT slot: the table entry is a zero
      // offset, which is what the original tools left behind for a hole and
      // is distinct from `#message N ""`, a present but empty message.
      const str = this.peek().type === "string" ? this.next() : null;
      this.oneText();
      const n = Number(num.text);
      if (n < 1 || n > 255) throw new AssemblerError(MESSAGE_RANGE, num);
      if (this.explicitMessages.has(n))
        throw new AssemblerError(
          `Another #message has number ${n}. Give this one a different number.`,
          num,
        );
      this.explicitMessages.set(n, str === null ? null : str.text);
      return;
    }
    const name = this.expect(
      "ident",
      "#define needs a name and a number, such as #define lamp_lit 30.",
    );
    const value = this.next();
    const typed = /^([vfomsic])(\d+)$/.exec(value.type === "ident" ? value.text : "");
    if (value.type !== "number" && !typed) {
      // Later uses of the name are no mistakes of their own.
      this.defines.set(
        name.text,
        value.type === "string" ? { kind: "str", text: value.text } : { kind: "num", value: 0 },
      );
      throw new AssemblerError(
        value.type === "string"
          ? "#define gives a name to a number. Write this text inside the command that uses it."
          : "#define gives a name to a number, a variable such as v30 or a flag such as f30.",
        value,
      );
    }
    const n = Number(typed?.[2] ?? value.text);
    if (n > 255) throw new AssemblerError(BYTE_RANGE, value);
    if (this.defines.has(name.text))
      throw new AssemblerError(
        `Another #define is named ${name.text}. Give this one a different name.`,
        name,
      );
    this.defines.set(
      name.text,
      typed
        ? { kind: typed[1] as "v" | "f" | "o" | "m" | "s" | "i" | "c", index: n }
        : { kind: "num", value: n },
    );
    this.addDefinition("define", name);
  }

  private parseBlock(keyword: "if" | "else"): Stmt[] {
    const open = this.peek();
    if (this.is(")")) throw this.unmatched(open);
    if (!this.is("{"))
      throw new AssemblerError(
        `Put the commands for this ${keyword} between { and }.`,
        this.gap().place,
      );
    this.next();
    const out: Stmt[] = [];
    while (!this.is("}")) {
      if (this.peek().type === "eof")
        throw new AssemblerError("This { has no matching }. Add } after its last command.", open);
      this.parseEntry(out, true);
    }
    this.next();
    return out;
  }

  private parseStmt(): Stmt {
    const tok = this.peek();
    const statementId = this.nextStatementId++;
    this.enter(tok);
    const body = this.parseStmtBody();
    this.depth--;
    return { ...body, tok, end: this.tokens[this.pos - 1]!.end, statementId };
  }

  private parseStmtBody(): StmtBody {
    const tok = this.next();
    if (this.is("}", tok) || this.is(";", tok)) throw this.unmatched(tok);
    const name = this.peek();
    if ((this.is("++", tok) || this.is("--", tok)) && name.type === "ident") {
      const text = name.text + tok.text;
      const place = { ...tok, end: name.end };
      throw new AssemblerError(`Write ${text} here.`, place, rewrite(place, text));
    }
    if (tok.type !== "ident")
      throw new AssemblerError('Start with a command, such as print("Hello");', tok);
    if (tok.text === "if") {
      const test = this.parseTest();
      const then = this.parseBlock("if");
      let else_: Stmt[] | null = null;
      if (this.peek().type === "ident" && this.peek().text === "else") {
        this.next();
        if (this.peek().type === "ident" && this.peek().text === "if")
          this.parseEntry((else_ = []), true);
        else else_ = this.parseBlock("else");
      }
      return { type: "if", test, then, else_ };
    }
    if (tok.text === "else") throw new AssemblerError("This else has no if before it.", tok);
    if (this.is("==")) {
      const help = rewrite(this.peek(), "=");
      throw new AssemblerError("Use = to change a variable. == compares, inside if.", tok, help);
    }
    if (changesVariable(this.peek())) {
      this.pos--;
      return this.parseChange();
    }
    if (tok.text === "return") {
      if (this.is("(")) {
        this.next();
        this.mark(")");
      }
      this.mark(";");
      return { type: "return" };
    }
    if (tok.text === "goto") {
      const open = this.is("(");
      if (open) this.next();
      const label = this.expect("ident", "goto needs the name of a label, such as goto done;");
      this.reference("label", label);
      if (open) this.mark(")");
      this.mark(";");
      return { type: "goto", label: label.text, tok };
    }
    this.requireCommand("action", tok);
    const args = this.parseArgs(tok);
    this.mark(";");
    return { type: "action", name: tok.text, args, tok };
  }

  /** `v30 = 5`, `v30 += v31` and `v30++` are the actions assignn, addv and increment. */
  private parseChange(): StmtBody {
    const tok = this.peek();
    const target = this.parseRef("var");
    // On the left, a numeric name is the variable with that number.
    const left: Ref = target.kind === "num" ? { kind: "v", index: target.value, tok } : target;
    if (left.kind !== "v")
      throw new AssemblerError(
        left.kind === "f"
          ? `${tok.text} is a flag. Use set(${tok.text}) or reset(${tok.text}).`
          : "Only a variable changes this way, such as v30 = 5.",
        tok,
      );
    const mark = this.next().text;
    const change = (name: string, ...args: Ref[]): StmtBody => {
      this.requireCommand("action", { ...tok, text: name });
      return { type: "action", name, args: [left, ...args], tok };
    };
    if (mark === "++" || mark === "--") {
      this.mark(";");
      return change(CHANGES[mark]!);
    }
    const right = this.parseRef();
    this.mark(";");
    if (right.kind !== "num" && right.kind !== "v")
      throw new AssemblerError(
        "A variable holds a number. Use a number or another variable here.",
        right.tok ?? tok,
      );
    return change(CHANGES[mark]! + (right.kind === "num" ? "n" : "v"), right);
  }

  /** Name the nearest command, or the place where this one belongs. */
  private requireCommand(kind: "action" | "condition", tok: Token): void {
    const { profile } = this;
    if (!profile) return;
    const has = (asked: typeof kind) =>
      asked === "action" ? actionSpec(tok.text, profile) : conditionSpec(tok.text, profile);
    if (has(kind)) return;
    if (has(kind === "action" ? "condition" : "action"))
      throw new AssemblerError(
        kind === "action"
          ? `The condition '${tok.text}' belongs inside if ( ).`
          : `The action '${tok.text}' belongs on its own line, outside if ( ).`,
        tok,
      );
    const hint = advice(tok.text, tok);
    if (hint) throw hint;
    if (knownCommand(kind, tok.text))
      throw new AssemblerError(
        `This game's interpreter, ${profile.id}, has no ${kind} '${tok.text}'. Use another command.`,
        tok,
      );
    this.readUnknownArgs(tok);
    const near = closestSpelling(tok.text, [
      ...(kind === "action" ? ["if", "goto", "return"] : []),
      ...commandNames(kind, profile),
    ]);
    throw new AssemblerError(
      `There is no ${kind} '${tok.text}'. ${near ? `Did you mean ${near}?` : "Check the spelling."}`,
      tok,
      near ? rewrite(tok, near) : {},
    );
  }

  /** Names stay known to Find references while the command itself is being typed. */
  private readUnknownArgs(tok: Token): void {
    const start = this.pos;
    if (!this.errors || !this.is("(")) return;
    try {
      this.parseArgs(tok);
    } catch (error) {
      if (!(error instanceof AssemblerError)) throw error;
      this.pos = start;
    }
  }

  /** Comma-separated operands in parentheses; their kinds help to name a mistake. */
  private parseArgs(command: Token): Ref[] {
    const operands =
      (knownCommand("action", command.text) ?? knownCommand("condition", command.text))?.operands ??
      [];
    this.mark("(");
    const args: Ref[] = [];
    while (args.length > 0 || !this.is(")")) {
      args.push(this.parseRef(command.text === "said" ? "word" : operands[args.length]));
      if (command.text !== "said") this.oneText();
      if (this.is(",")) {
        this.next();
        continue;
      }
      const got = this.peek();
      const value = ["ident", "number", "string"].includes(got.type);
      if (value && got.line === this.tokens[this.pos - 1]!.line) this.mark(",");
      break;
    }
    this.mark(")");
    return args;
  }

  /** The test of an if. Its block stays readable when the test itself has a mistake. */
  private parseTest(): TestExpr {
    const depth = this.depth;
    try {
      this.mark("(");
      const test = this.parseOr();
      this.mark(")");
      return test;
    } catch (error) {
      const next = this.tokens.findIndex(
        (token, index) => index >= this.pos && token.type === "punct" && "{};".includes(token.text),
      );
      if (!this.errors || !(error instanceof AssemblerError) || this.tokens[next]?.text !== "{")
        throw error;
      this.report(error);
      this.pos = next;
      this.depth = depth;
      return { type: "and", parts: [] };
    }
  }

  private parseRef(kind?: OperandKind | "word"): Ref {
    const tok = this.peek();
    if (tok.type === "number") {
      this.next();
      // said() word ids are 16-bit (9999 is the rest-of-line id); every other
      // operand is a byte, checked where it is emitted.
      const n = Number(tok.text);
      if (n > 0xffff) throw new AssemblerError(kind === "word" ? WORD_RANGE : BYTE_RANGE, tok);
      return { kind: "num", value: n, tok };
    }
    if (tok.type === "string") return { kind: "str", text: this.next().text, tok };
    if (tok.type !== "ident") {
      const { place, where } = this.gap();
      throw new AssemblerError(`Add a value ${where}.`, place);
    }
    this.next();
    const m = /^([vfomsiwc])(\d+)$/.exec(tok.text);
    if (m) {
      const index = Number(m[2]);
      const limit = m[1] === "w" ? 65535 : 255;
      if (index > limit)
        throw new AssemblerError(`${tok.text} is too high. The last one is ${m[1]}${limit}.`, tok);
      return { kind: m[1] as "v" | "f" | "o" | "i" | "m" | "s" | "w" | "c", index, tok };
    }
    const defined = this.defines.get(tok.text);
    this.reference("define", tok);
    if (defined !== undefined) return { ...defined, tok };
    const builtin = Object.hasOwn(this.builtins, tok.text) ? this.builtins[tok.text] : undefined;
    if (builtin) return { kind: builtin.kind, index: builtin.num, tok };
    throw this.unknownName(tok, kind);
  }

  private unknownName(tok: Token, operand?: OperandKind | "word"): AssemblerError {
    const kind = operand === "flag" ? "f" : operand === "var" ? "v" : undefined;
    const noun = operand && operand !== "word" ? OPERANDS[operand][0] : "a number";
    const near = closestSpelling(tok.text, [
      ...this.defines.keys(),
      ...Object.keys(this.builtins).filter((name) => this.builtins[name]!.kind === kind),
    ]);
    let last = tok;
    if (operand === "message")
      while (["ident", "number"].includes(this.peek().type) && this.peek().line === tok.line)
        last = this.next();
    const words = this.tokens.slice(this.tokens.indexOf(tok), this.tokens.indexOf(last) + 1);
    const quoted =
      operand === "message" || operand === "word"
        ? `"${words.map((word) => word.text).join(" ")}"`
        : undefined;
    const text = quoted ?? near;
    return new AssemblerError(
      `${kind ? `No ${noun.slice(2)}` : "Nothing"} is named ${tok.text}. ${
        quoted
          ? `Put ${operand === "word" ? "words" : "text"} in quotes: ${quoted}.`
          : near
            ? `Did you mean ${near}?`
            : operand === "item"
              ? "Write the number of the object, such as i0."
              : `Check the spelling, or give ${noun} this name.`
      }`,
      tok,
      {
        ...(text ? rewrite({ ...tok, end: last.end }, text) : {}),
        unknown: { name: tok.text, ...(kind ? { kind } : {}) },
      },
    );
  }

  private parseOr(): TestExpr {
    const first = this.parseAnd();
    if (this.peek().text !== "||") return first;
    const parts = [first];
    while (this.peek().text === "||") {
      this.next();
      parts.push(this.parseAnd());
    }
    return { type: "or", parts };
  }

  private parseAnd(): TestExpr {
    const first = this.parseUnary();
    if (this.peek().text !== "&&") return first;
    const parts = [first];
    while (this.peek().text === "&&") {
      this.next();
      parts.push(this.parseUnary());
    }
    return { type: "and", parts };
  }

  private parseUnary(): TestExpr {
    const tok = this.peek();
    this.enter(tok);
    let result = this.parseUnaryBody();
    this.depth--;
    const end = this.tokens[this.pos - 1]!.end;
    if (result.type === "cond") result = { ...result, end };
    else if (result.type === "not" && result.inner.type === "cond") {
      result = { ...result, inner: { ...result.inner, end } };
    }
    return result;
  }

  private parseUnaryBody(): TestExpr {
    const tok = this.peek();
    if (this.is("!")) {
      this.next();
      return { type: "not", inner: this.parseUnary() };
    }
    if (this.is("(")) {
      this.next();
      const inner = this.parseOr();
      this.mark(")");
      // Parentheses around exactly one literal are meaningful, not redundant:
      // they ask for a one-term OR group (0xfc <pred> 0xfc). See the header.
      if (inner.type === "cond" || (inner.type === "not" && inner.inner.type === "cond")) {
        return { type: "group", inner };
      }
      return inner;
    }
    const nextTok = this.tokens[this.pos + 1];
    if (nextTok?.type === "punct" && ["==", "!=", "<", ">", "<=", ">="].includes(nextTok.text)) {
      const left = this.parseRef("var");
      const op = this.next().text;
      const right = this.parseRef();
      return this.buildComparison(left, op, right, tok);
    }
    if (nextTok && this.is("=", nextTok))
      throw new AssemblerError("Use == to compare. One = changes a variable.", nextTok, {
        fix: { start: nextTok.start, end: nextTok.end, text: "==" },
      });
    if (tok.type !== "ident") throw new AssemblerError(CONDITION_NEEDED, this.gap().place);
    if (tok.text === "not" && !this.defines.has(tok.text)) throw advice(tok.text, tok)!;
    // A name the author gave to a flag comes before a condition with that name.
    const command = conditionSpec(tok.text) && !this.defines.has(tok.text);
    if (command || (nextTok && this.is("(", nextTok))) {
      this.requireCommand("condition", tok);
      this.next();
      return { type: "cond", name: tok.text, args: this.parseArgs(tok), tok };
    }
    const ref = this.parseRef("flag");
    if (ref.kind === "f") return { type: "cond", name: "isset", args: [ref], tok };
    if (ref.kind === "v")
      throw new AssemblerError(
        `${tok.text} is a variable. Compare it with a number, such as ${tok.text} > 0.`,
        tok,
      );
    if (ref.kind !== "num") throw new AssemblerError(CONDITION_NEEDED, tok);
    // Released LOGICs test a system flag by its name, also where a #define gives it a number.
    if (Object.hasOwn(this.builtins, tok.text) && this.builtins[tok.text]!.kind === "f")
      return { type: "cond", name: "isset", args: [ref], tok };
    const isset = `isset(${tok.text})`;
    throw new AssemblerError(`Write ${isset} to test a flag.`, tok, rewrite(tok, isset));
  }

  private buildComparison(left: Ref, op: string, right: Ref, tok: Token): TestExpr {
    if (left.kind === "f") {
      const isTrue = right.kind === "num" && right.value === 1;
      const isFalse = right.kind === "num" && right.value === 0;
      if (op === "==") {
        if (isTrue) return { type: "cond", name: "isset", args: [left], tok };
        if (isFalse)
          return { type: "not", inner: { type: "cond", name: "isset", args: [left], tok } };
      }
      if (op === "!=") {
        if (isTrue)
          return { type: "not", inner: { type: "cond", name: "isset", args: [left], tok } };
        if (isFalse) return { type: "cond", name: "isset", args: [left], tok };
      }
      throw new AssemblerError(
        `A flag is on or off. Write isset(${tok.text}) or !isset(${tok.text}).`,
        tok,
      );
    }
    if (left.kind === "v") {
      if (right.kind === "num") {
        switch (op) {
          case "==":
            return { type: "cond", name: "equaln", args: [left, right], tok };
          case "!=":
            return {
              type: "not",
              inner: { type: "cond", name: "equaln", args: [left, right], tok },
            };
          case "<":
            return { type: "cond", name: "lessn", args: [left, right], tok };
          case ">":
            return { type: "cond", name: "greatern", args: [left, right], tok };
          case "<=":
            return {
              type: "not",
              inner: { type: "cond", name: "greatern", args: [left, right], tok },
            };
          case ">=":
            return {
              type: "not",
              inner: { type: "cond", name: "lessn", args: [left, right], tok },
            };
        }
      }
      if (right.kind === "v") {
        switch (op) {
          case "==":
            return { type: "cond", name: "equalv", args: [left, right], tok };
          case "!=":
            return {
              type: "not",
              inner: { type: "cond", name: "equalv", args: [left, right], tok },
            };
          case "<":
            return { type: "cond", name: "lessv", args: [left, right], tok };
          case ">":
            return { type: "cond", name: "greaterv", args: [left, right], tok };
          case "<=":
            return {
              type: "not",
              inner: { type: "cond", name: "greaterv", args: [left, right], tok },
            };
          case ">=":
            return {
              type: "not",
              inner: { type: "cond", name: "lessv", args: [left, right], tok },
            };
        }
      }
    }
    throw new AssemblerError(
      "Compare a variable with a number or another variable, such as v30 == 5.",
      tok,
    );
  }
}

// ---------- Public entry ----------

/** Parse a whole logic source, enforcing the input ceilings, or throw AssemblerError. */
export function parseLogicSyntax(
  source: string,
  builtins = systemBindings(),
  profile?: AgiProfile,
  includes?: AssemblerError[],
): {
  readonly tokens: Token[];
  readonly program: Stmt[];
  readonly explicitMessages: Map<number, string | null>;
} {
  checkSourceSize(source);
  const tokens = lex(source, undefined, includes);
  const parser = new Parser(source, tokens, undefined, builtins, profile);
  parser.parseProgram();
  return { tokens, program: parser.program, explicitMessages: parser.explicitMessages };
}

/** Tokenize the same strict source grammar without resolving names or emitting bytes. */
export function scanLogicTokens(source: string): Token[] {
  checkSourceSize(source);
  return lex(source);
}

function checkSourceSize(source: string): void {
  // Count UTF-8 input bytes without a platform encoder or intermediate buffer.
  let sourceBytes = 0;
  for (let i = 0; i < source.length; i++) {
    const point = source.codePointAt(i)!;
    sourceBytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (point > 0xffff) i++;
    if (sourceBytes > MAX_SOURCE_BYTES)
      throw new AssemblerError("source byte limit exceeded", { line: 1, col: 1, start: 0, end: 1 });
  }
}

/**
 * Editor analysis recovers incomplete statements using the strict parser's own
 * grammar. Recovered trees are for navigation only; compilation always reparses
 * strictly. Work/size failures become bounded diagnostics, never partial bytes.
 */
export function analyzeLogicSyntax(
  source: string,
  builtins = systemBindings(),
  profile?: AgiProfile,
): {
  readonly tokens: readonly Token[];
  readonly program: readonly Stmt[];
  readonly definitions: readonly NamedDefinition[];
  readonly references: readonly NamedReference[];
  readonly diagnostics: readonly ReturnType<typeof mistake>[];
  /** Lines that ask for another file: warnings while everything else reads. */
  readonly includes: readonly ReturnType<typeof mistake>[];
} {
  const includes: AssemblerError[] = [];
  const errors: AssemblerError[] = [];
  let tokens: Token[] = [];
  let parser: Parser | undefined;
  try {
    checkSourceSize(source);
    tokens = lex(source, errors, includes);
    parser = new Parser(source, tokens, errors, builtins, profile);
    parser.parseProgram();
  } catch (error) {
    if (!(error instanceof AssemblerError)) throw error;
    errors.push(error);
  }
  return {
    tokens,
    program: parser?.program ?? [],
    definitions: parser?.definitions ?? [],
    references: parser?.resolvedReferences() ?? [],
    diagnostics: errors.sort((a, b) => a.start - b.start).map(mistake),
    includes: includes.map(mistake),
  };
}
