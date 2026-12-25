/**
 * AGI logic assembler: source text -> real logic resource bytecode.
 *
 * This is the primary tool the authoring agent uses. Errors are precise
 * (line:col) because they feed the agent's retry loop.
 *
 * Source syntax (classic AGI flavor, tightened):
 *
 *   #message 1 "You are standing in a clearing."
 *   #define  fDoorOpen 42
 *
 *   start:
 *   if (isset(f5) && !isset(fDoorOpen)) {
 *     print(1);
 *     print("inline text auto-allocated as a message");
 *     goto done;
 *   } else {
 *     if (said("open", "door") || said("unlock", "door")) {
 *       set(fDoorOpen);
 *     }
 *   }
 *   done:
 *
 * Tests support !, &&, || and parentheses. Any boolean shape is accepted:
 * the compiler normalizes to CNF (AND of OR-clauses), which is what the AGI
 * condition-list bytecode encodes (0xfc OR-groups, 0xfd NOT per predicate).
 *
 * That form can ask one written test twice, or before its turn. said() and
 * have.key() consume the input they answer, so a condition where it would do so
 * to them becomes one `if` per part, joined by jumps, and asks left to right.
 *
 * ONE-TERM OR GROUPS. Parentheses around a *single* literal are not redundant:
 * they ask for the 0xfc markers around that one predicate, which real Sierra
 * logics contain and which must survive a disassemble/re-assemble round trip.
 * So `if ((isset(f1)))` emits `ff fc 07 01 fc ff`, while `if (isset(f1))`
 * emits `ff 07 01 ff`. The rule is narrow on purpose: it applies only when the
 * parenthesized expression is one condition (optionally negated) and that
 * group survives normalization as a whole conjunct. Parentheses around
 * anything longer keep their ordinary grouping meaning, and a group that ends
 * up merged into a longer OR clause simply unwraps — the markers the clause
 * already needs are the same ones.
 *
 * LABELS may appear at any nesting depth, including inside an if/else block,
 * and `goto` reaches any of them; a label emits no bytes, it only names the
 * byte offset it sits at. Label names are one flat namespace per logic, so
 * duplicates are an error wherever they are.
 *
 * MESSAGE TEXT is a byte string, one source character per byte. The lexer
 * understands the C escapes \n, \r, \\ and \" plus \xNN for any other byte;
 * a raw newline inside a literal is still an error. `#message N "text"`
 * defines message N; `#message N` with no text declares slot N ABSENT (a zero
 * offset in the table), which is distinct from `#message N ""`, an empty but
 * present message that still costs a terminator byte.
 *
 * said() words resolve through the caller-supplied dictionary (word -> id).
 * "*" is the any-one-word wildcard (id 1), "..." the rest-of-line terminator
 * (id 0x270f). AGI Studio's spellings of the two, "anyword" and "rol", are
 * accepted as well unless the game's own dictionary defines those words.
 *
 * Numbered refs accept v5 / f5 / o5 / i5 / m5 / s5 / w5 / c5 tokens or plain
 * numbers. Word IDs are 16-bit; other operands are bytes. Numeric #defines
 * resolve in the command argument's context.
 */

import {
  actionSpec,
  conditionSpec,
  GOTO,
  IF,
  NOT,
  OR,
  OPERANDS,
  readableSignature,
  RETURN,
  SAID_ANY_WORD,
  SAID_REST,
  type ActionSpec,
  type OperandKind,
} from "./opcodes.ts";
import { closestSpelling } from "./spelling.ts";
import type { SystemBinding } from "./systemNames.ts";
import { buildLogicResource } from "./resource.ts";
import { DEFAULT_V2_PROFILE, type AgiProfile } from "../runtime/profile.ts";
import {
  type analyzeLogicSyntax,
  AssemblerError,
  BYTE_RANGE,
  MAX_DEPTH,
  MAX_DIAGNOSTICS,
  MESSAGE_RANGE,
  mistake,
  parseLogicSyntax,
  type Ref,
  type Stmt,
  type TestExpr,
  type Token,
} from "./syntax.ts";

export { AssemblerError };

export interface LogicSourceEntry {
  readonly emissionId: number;
  readonly statementId: number;
  readonly kind: "action" | "return" | "goto" | "if" | "predicate" | "generated-jump";
  /** Half-open offsets into the exact input source, in UTF-16 code units. */
  readonly start: number;
  readonly end: number;
  /** Half-open byte offsets into code, excluding resource/message framing. */
  readonly pc: number;
  readonly endPc: number;
}

export interface LogicSourceMap {
  readonly version: 1;
  /** Exact compiler input, including any caller-supplied prelude. */
  readonly source: string;
  readonly profileId: string;
  readonly codeLength: number;
  readonly entries: readonly LogicSourceEntry[];
}

export interface AssembleDiagnostic {
  readonly code: "builtin-shadow" | "divide-by-zero" | "include";
  readonly message: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly col: number;
}

// Application work ceilings, not interpreter format limits. Bound both parsing
// and strict lowering before allocating expanded condition trees.
const MAX_LOWERING_WORK = 100_000;
const MAX_CLAUSE_UNITS = 16_384;

export interface AssembleOptions {
  readonly builtins?: Readonly<Record<string, SystemBinding>>;
  /** Capture origins for this exact input; never implicitly bind to a live run. */
  readonly sourceMap?: boolean;
  /** Instruction vocabulary and widths; defaults to AGI 2.936. */
  readonly profile?: AgiProfile;
  /** Lowercase word -> dictionary id, for said() resolution. */
  readonly dictionary: ReadonlyMap<string, number>;
  /** Ask one said() twice where earlier releases did, for bytes that are already out. */
  readonly repeatTests?: boolean;
}

export interface AssembleResult {
  /** Complete logic resource payload (framing + encrypted messages). */
  readonly payload: Uint8Array;
  /** Just the bytecode section. */
  readonly code: Uint8Array;
  /** 1-based message table (index 0 unused placeholder; `null` = absent slot). */
  readonly messages: readonly (string | null)[];
  readonly diagnostics: readonly AssembleDiagnostic[];
  readonly sourceMap?: LogicSourceMap;
}

// ---------- Test normalization to CNF ----------

class LoweringBudget {
  private remaining = MAX_LOWERING_WORK;
  private tok: Token;

  constructor(tok: Token) {
    this.tok = tok;
  }

  locate(tok: Token): void {
    this.tok = tok;
  }

  charge(units = 1, depth = 0): void {
    if (depth > MAX_DEPTH || units > this.remaining) {
      throw new AssemblerError("condition lowering work limit exceeded", this.tok);
    }
    this.remaining -= units;
  }
}

function nnf(t: TestExpr, negate: boolean, budget: LoweringBudget, depth = 0): TestExpr {
  budget.charge(1, depth);
  switch (t.type) {
    case "cond":
      return negate ? { type: "not", inner: t } : t;
    case "not":
      return nnf(t.inner, !negate, budget, depth + 1);
    case "and":
      return negate
        ? { type: "or", parts: t.parts.map((p) => nnf(p, true, budget, depth + 1)) }
        : { type: "and", parts: t.parts.map((p) => nnf(p, false, budget, depth + 1)) };
    case "or":
      return negate
        ? { type: "and", parts: t.parts.map((p) => nnf(p, true, budget, depth + 1)) }
        : { type: "or", parts: t.parts.map((p) => nnf(p, false, budget, depth + 1)) };
    case "group":
      // A group only ever wraps a literal, so negation stays inside it.
      return { type: "group", inner: nnf(t.inner, negate, budget, depth + 1) };
  }
}

/**
 * Distribute OR over AND until the root is an AND of clauses of ORs of literals. `written`
 * keeps the literals of a clause in the order they were written.
 */
function distribute(t: TestExpr, budget: LoweringBudget, written: boolean, depth = 0): TestExpr {
  budget.charge(1, depth);
  const inside = (part: TestExpr) => distribute(part, budget, written, depth + 1);
  if (t.type !== "or") {
    if (t.type === "and") return { type: "and", parts: t.parts.map(inside) };
    return t;
  }
  const parts = t.parts.map(inside);
  const andIdx = parts.findIndex((p) => p.type === "and");
  if (andIdx === -1) return { type: "or", parts };
  const andPart = parts[andIdx] as { type: "and"; parts: TestExpr[] };
  const rest = parts.filter((_, i) => i !== andIdx);
  // (A && B) || rest  =>  (A || rest) && (B || rest)
  budget.charge(andPart.parts.length * (rest.length + 1), depth);
  return inside({
    type: "and",
    parts: andPart.parts.map((p) => ({
      type: "or",
      parts: written ? parts.map((part, i) => (i === andIdx ? p : part)) : [p, ...rest],
    })),
  });
}

interface Literal {
  readonly cond: Extract<TestExpr, { type: "cond" }>;
  readonly negated: boolean;
}

/** One CNF conjunct. `group` asks for the 0xfc markers around its literals. */
interface Clause {
  readonly lits: Literal[];
  readonly group: boolean;
}

function literalOf(expr: TestExpr): Literal {
  if (expr.type === "group") return literalOf(expr.inner);
  if (expr.type === "not" && expr.inner.type === "cond") {
    return { cond: expr.inner, negated: true };
  }
  if (expr.type === "cond") return { cond: expr, negated: false };
  throw new Error("internal: non-literal in CNF clause");
}

/** `test` is in negation normal form. */
function toClauses(test: TestExpr, tok: Token, budget: LoweringBudget, written: boolean): Clause[] {
  const normalized = distribute(test, budget, written);
  const clauses: Clause[] = [];
  let units = 0;
  const append = (part: TestExpr): void => {
    budget.charge();
    if (part.type === "and") {
      for (const child of part.parts) append(child);
      return;
    }
    const lits: Literal[] = [];
    const collect = (expr: TestExpr): void => {
      budget.charge();
      if (expr.type === "or") {
        for (const child of expr.parts) collect(child);
      } else {
        if (++units > MAX_CLAUSE_UNITS) {
          throw new AssemblerError("condition clause/literal limit exceeded", tok);
        }
        lits.push(literalOf(expr));
      }
    };
    collect(part);
    if (++units > MAX_CLAUSE_UNITS) {
      throw new AssemblerError("condition clause/literal limit exceeded", tok);
    }
    clauses.push({ lits, group: part.type === "group" || lits.length > 1 });
  };
  append(normalized);
  return clauses;
}

// ---------- Emitter ----------

class Emitter {
  private buf: number[] = [];
  readonly entries: LogicSourceEntry[] = [];
  readonly warnings: AssembleDiagnostic[] = [];
  readonly lowering: LoweringBudget;
  repeatTests = false;
  private readonly mapping: boolean;
  private location: Token;
  /** Present only when every mistake is wanted; the bytes are then discarded. */
  private readonly errors: AssemblerError[] | undefined;

  constructor(mapping: boolean, location: Token, errors?: AssemblerError[]) {
    this.mapping = mapping;
    this.errors = errors;
    this.location = location;
    this.lowering = new LoweringBudget(location);
  }

  locate(tok: Token): void {
    this.location = tok;
  }

  /** Emit one part, or note its mistake and go on when all of them are wanted. */
  attempt(emit: () => void): void {
    try {
      emit();
    } catch (error) {
      if (!this.errors || !(error instanceof AssemblerError)) throw error;
      if (this.errors.length < MAX_DIAGNOSTICS) this.errors.push(error);
    }
  }

  record(
    kind: LogicSourceEntry["kind"],
    stmt: Stmt,
    pc: number,
    endPc: number,
    origin: { tok: Token; end?: number } = stmt,
  ): void {
    if (!this.mapping) return;
    this.entries.push({
      emissionId: this.entries.length,
      statementId: stmt.statementId,
      kind,
      start: origin.tok.start,
      end: origin.end ?? origin.tok.end,
      pc,
      endPc,
    });
  }

  checkCapacity(count: number): void {
    // Even a LOGIC without messages needs five framing bytes in its u16 record.
    if (this.buf.length + count > 65530) {
      throw new AssemblerError("logic code length limit exceeded", this.location);
    }
  }
  private readonly fixups: { at: number; label: string; tok: Token }[] = [];
  readonly labelPos = new Map<string, number>();

  get position(): number {
    return this.buf.length;
  }

  byte(b: number): void {
    this.checkCapacity(1);
    this.buf.push(b & 0xff);
  }

  /** Signed 16-bit little-endian displacement; patched later or written now. */
  s16(value: number): void {
    if (value < -32768 || value > 32767) {
      throw new AssemblerError(
        "jump displacement out of s16 range (logic too large)",
        this.location,
      );
    }
    this.checkCapacity(2);
    this.buf.push(value & 0xff, (value >> 8) & 0xff);
  }

  patchS16(at: number, value: number): void {
    if (value < -32768 || value > 32767) {
      throw new AssemblerError(
        "jump displacement out of s16 range (logic too large)",
        this.location,
      );
    }
    this.buf[at] = value & 0xff;
    this.buf[at + 1] = (value >> 8) & 0xff;
  }

  /** Emit a jump the author did not write; `land` gives it its target. */
  jump(stmt: Stmt): number {
    const pc = this.position;
    this.byte(GOTO);
    this.s16(0);
    this.record("generated-jump", stmt, pc, this.position);
    return pc + 1;
  }

  /** Make the displacement at `at` lead here. It counts from the byte after it. */
  land(at: number): void {
    this.patchS16(at, this.position - (at + 2));
  }

  markLabel(name: string): void {
    this.labelPos.set(name, this.position);
  }

  emitGoto(label: string, tok: Token): void {
    this.byte(GOTO);
    this.fixups.push({ at: this.position, label, tok });
    this.s16(0);
  }

  resolveFixups(): void {
    for (const f of this.fixups)
      this.attempt(() => {
        const target = this.labelPos.get(f.label);
        if (target === undefined) {
          const near = closestSpelling(f.label, this.labelPos.keys());
          throw new AssemblerError(
            `No label is named ${f.label}. ${near ? `Did you mean ${near}?` : `Add ${f.label}: where the jump lands.`}`,
            f.tok,
          );
        }
        // Delta is relative to the position immediately after the 2 delta bytes.
        this.patchS16(f.at, target - (f.at + 2));
      });
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

// ---------- Condition/action validation & emission ----------

function checkCount(kind: "action" | "condition", spec: ActionSpec, count: number, tok: Token) {
  const wanted = spec.operands.length;
  if (count === wanted) return;
  throw new AssemblerError(
    `The ${kind} '${spec.name}' needs ${wanted || "no"} ${wanted === 1 ? "value" : "values"}, and this has ${count || "none"}: ${readableSignature(spec)}.`,
    tok,
  );
}

function refByte(ref: Ref, operand: OperandKind, tok: Token): number {
  const at = ref.tok ?? tok;
  const [noun, example] = OPERANDS[operand];
  if (ref.kind === "str") throw new AssemblerError(`Write ${noun} here, such as ${example}.`, at);
  const value = ref.kind === "num" ? ref.value : ref.index;
  if (value > 255) throw new AssemblerError(BYTE_RANGE, at);
  return value;
}

function emitCondition(
  e: Emitter,
  lit: Literal,
  dictionary: ReadonlyMap<string, number>,
  profile: AgiProfile,
): void {
  // The parser admits only this interpreter's commands.
  const spec = conditionSpec(lit.cond.name, profile)!;
  if (spec.name === "said") {
    if (lit.cond.args.length > 255)
      throw new AssemblerError("said() supports at most 255 words", lit.cond.tok);
    if (lit.cond.args.length === 0)
      throw new AssemblerError('Put a word in said, such as said("look").', lit.cond.tok);
    if (lit.negated) e.byte(NOT);
    e.byte(spec.code);
    e.byte(lit.cond.args.length);
    for (const arg of lit.cond.args) {
      let id: number;
      if (arg.kind === "str") {
        const w = arg.text.toLowerCase();
        const found = dictionary.get(w);
        if (w === "*" || (w === "anyword" && found === undefined)) id = SAID_ANY_WORD;
        else if (w === "..." || (w === "rol" && found === undefined)) id = SAID_REST;
        else {
          if (found === undefined) {
            const near = closestSpelling(w, dictionary.keys());
            throw new AssemblerError(
              `The word '${arg.text}' is not in the dictionary. Add it to WORDS${near ? `, or use ${near}` : ""}.`,
              arg.tok ?? lit.cond.tok,
            );
          }
          id = found;
        }
        // A dictionary comes from the caller, so its ids are checked here.
        if (!Number.isInteger(id) || id < 0 || id > 65535)
          throw new AssemblerError("said dictionary id must be 0..65535", lit.cond.tok);
      } else {
        id = arg.kind === "num" ? arg.value : arg.index;
      }
      e.byte(id & 0xff);
      e.byte((id >> 8) & 0xff);
    }
    return;
  }
  checkCount("condition", spec, lit.cond.args.length, lit.cond.tok);
  if (lit.negated) e.byte(NOT);
  e.byte(spec.code);
  lit.cond.args.forEach((arg, i) => e.byte(refByte(arg, spec.operands[i]!, lit.cond.tok)));
}

const ZERO_DIVISOR = "Dividing by zero gives 0 here. Original interpreters may do something else.";

/** said() answers a line once, and have.key() takes the key. The other tests only look. */
const CONSUMING: Record<string, true> = { said: true, "have.key": true };

function consumes(test: TestExpr): boolean {
  if (test.type === "cond") return CONSUMING[test.name] === true;
  return "parts" in test ? test.parts.some(consumes) : consumes(test.inner);
}

/** Falls through when the test holds. `no` collects the jumps to take when it fails. */
function emitTest(
  e: Emitter,
  stmt: Extract<Stmt, { type: "if" }>,
  test: TestExpr,
  no: number[],
  dictionary: ReadonlyMap<string, number>,
  profile: AgiProfile,
  start = e.position,
  budget = e.lowering,
): void {
  const once = !e.repeatTests && consumes(test);
  const clauses = toClauses(test, stmt.tok, budget, once);
  const asked = clauses.flatMap(({ lits }) => lits.map(({ cond }) => cond));
  // One that would be asked again, or after a test written behind it, needs an if of its own.
  let furthest = -1;
  const outOfTurn = asked.some(({ name, tok }) => {
    const passed = tok.start <= furthest;
    furthest = Math.max(furthest, tok.start);
    return passed && CONSUMING[name];
  });
  if ((test.type === "and" || test.type === "or") && once && outOfTurn) {
    const yes: number[] = [];
    test.parts.forEach((part, i) => {
      const settles = test.type === "or" && i < test.parts.length - 1;
      const next = settles ? [] : no;
      // The whole test has paid for its parts, so a LOGIC may hold as many rules as it could before.
      const paid = new LoweringBudget(stmt.tok);
      emitTest(e, stmt, part, next, dictionary, profile, start, paid);
      if (!settles) return;
      yes.push(e.jump(stmt));
      for (const at of next) e.land(at);
    });
    for (const at of yes) e.land(at);
    return;
  }
  const at = e.position;
  e.byte(IF);
  for (const clause of clauses) {
    if (clause.group) e.byte(OR);
    for (const lit of clause.lits) {
      const pc = e.position;
      e.locate(lit.cond.tok);
      emitCondition(e, lit, dictionary, profile);
      e.record("predicate", stmt, pc, e.position, lit.cond);
    }
    if (clause.group) e.byte(OR);
  }
  e.locate(stmt.tok);
  e.byte(IF);
  no.push(e.position);
  e.s16(0);
  // A written `if` is one place to stop, however many the game needs for it.
  e.record(at === start ? "if" : "generated-jump", stmt, at, e.position);
}

// ---------- Messages ----------

class MessageTable {
  private readonly byNumber = new Map<number, string | null>();
  private readonly inlineNumbers = new Map<string, number>();
  private nextInline: number;

  constructor(explicit: Map<number, string | null>) {
    for (const [n, text] of explicit) this.byNumber.set(n, text);
    this.nextInline = explicit.size === 0 ? 1 : Math.max(...explicit.keys()) + 1;
  }

  /** Message number for an inline string literal; identical text dedupes. */
  intern(text: string, tok: Token): number {
    const existing = this.inlineNumbers.get(text);
    if (existing !== undefined) return existing;
    for (const [n, t] of this.byNumber) if (t === text) return n;
    if (this.nextInline > 255) {
      throw new AssemblerError(
        "This LOGIC has 255 messages, the most it can hold. Move some of them to another LOGIC.",
        tok,
      );
    }
    const n = this.nextInline++;
    this.byNumber.set(n, text);
    this.inlineNumbers.set(text, n);
    return n;
  }

  resolve(ref: Ref, tok: Token): number {
    tok = ref.tok ?? tok;
    if (ref.kind === "str") return this.intern(ref.text, tok);
    const n = ref.kind === "num" ? ref.value : ref.index;
    if (n < 1 || n > 255) throw new AssemblerError(MESSAGE_RANGE, tok);
    return n;
  }

  /**
   * 1-based array; index 0 is an unused placeholder. A number no directive or
   * inline string claimed is `null`: an absent slot, not an empty message.
   */
  finalize(): readonly (string | null)[] {
    const max = this.byNumber.size === 0 ? 0 : Math.max(...this.byNumber.keys());
    const out: (string | null)[] = [""];
    for (let n = 1; n <= max; n++) out.push(this.byNumber.get(n) ?? null);
    return out;
  }
}

// ---------- Statement emission ----------

function emitStmt(
  e: Emitter,
  stmt: Stmt,
  messages: MessageTable,
  dictionary: ReadonlyMap<string, number>,
  profile: AgiProfile,
): void {
  e.locate(stmt.tok);
  const pc = e.position;
  switch (stmt.type) {
    case "return":
      e.byte(RETURN);
      e.record("return", stmt, pc, e.position);
      return;
    case "label":
      // Emits nothing; it just names the current byte offset for goto.
      e.markLabel(stmt.name);
      return;
    case "goto":
      e.emitGoto(stmt.label, stmt.tok);
      e.record("goto", stmt, pc, e.position);
      return;
    case "if": {
      const no: number[] = [];
      e.attempt(() => {
        e.lowering.locate(stmt.tok);
        emitTest(e, stmt, nnf(stmt.test, false, e.lowering), no, dictionary, profile);
      });
      for (const s of stmt.then) e.attempt(() => emitStmt(e, s, messages, dictionary, profile));
      if (stmt.else_ !== null) {
        e.locate(stmt.tok);
        const end = e.jump(stmt);
        for (const at of no) e.land(at);
        for (const s of stmt.else_) e.attempt(() => emitStmt(e, s, messages, dictionary, profile));
        e.land(end);
      } else for (const at of no) e.land(at);
      return;
    }
    case "action": {
      const spec = actionSpec(stmt.name, profile)!;
      checkCount("action", spec, stmt.args.length, stmt.tok);
      e.byte(spec.code);
      spec.operands.forEach((kind, i) => {
        const arg = stmt.args[i]!;
        const value =
          kind === "message" ? messages.resolve(arg, stmt.tok) : refByte(arg, kind, stmt.tok);
        e.byte(value);
        if (spec.name === "divn" && i === 1 && value === 0 && e.warnings.length < MAX_DIAGNOSTICS)
          e.warnings.push({
            ...mistake(new AssemblerError(ZERO_DIVISOR, arg.tok ?? stmt.tok)),
            code: "divide-by-zero",
          });
      });
      e.record("action", stmt, pc, e.position);
      return;
    }
  }
}

// ---------- Public entry ----------

/**
 * Every mistake in a source, in reading order, so an author can fix them in
 * one pass. `syntax` is an analysis of the source under the same profile.
 */
export function logicMistakes(
  syntax: ReturnType<typeof analyzeLogicSyntax>,
  { profile = DEFAULT_V2_PROFILE, dictionary }: AssembleOptions,
): ReturnType<typeof mistake>[] {
  const last = syntax.tokens.at(-1);
  // A source past the input limits was never read.
  if (!last) return [...syntax.diagnostics];
  const errors: AssemblerError[] = [];
  const e = new Emitter(false, last, errors);
  const messages = new MessageTable(new Map());
  for (const stmt of syntax.program)
    e.attempt(() => emitStmt(e, stmt, messages, dictionary, profile));
  // An unread statement may hold the label, so a missing one is certain only without them.
  if (!syntax.diagnostics.length) e.resolveFixups();
  const mistakes = [...syntax.diagnostics, ...errors.map(mistake)];
  // An unknown name probably came from the file that was never read.
  if (mistakes.some((entry) => entry.unknown)) mistakes.push(...syntax.includes);
  return mistakes.sort((a, b) => a.start - b.start);
}

export function assembleLogic(source: string, opts: AssembleOptions): AssembleResult {
  const includes: AssemblerError[] = [];
  let result: AssembleResult;
  try {
    result = compile(source, opts, includes);
  } catch (error) {
    throw error instanceof AssemblerError && error.help.unknown ? (includes[0] ?? error) : error;
  }
  if (!includes.length) return result;
  const skipped = includes.map((line) => ({ ...mistake(line), code: "include" as const }));
  return { ...result, diagnostics: [...skipped, ...result.diagnostics] };
}

function compile(
  source: string,
  opts: AssembleOptions,
  includes: AssemblerError[],
): AssembleResult {
  const profile = opts.profile ?? DEFAULT_V2_PROFILE;
  const { tokens, program, explicitMessages } = parseLogicSyntax(
    source,
    opts.builtins,
    profile,
    includes,
  );

  const messages = new MessageTable(explicitMessages);
  const e = new Emitter(opts.sourceMap === true, tokens[0]!);
  e.repeatTests = opts.repeatTests === true;
  for (const stmt of program) emitStmt(e, stmt, messages, opts.dictionary, profile);
  // A final label names the implicit return, even after an explicit early exit.
  if (program.at(-1)?.type !== "return") e.byte(RETURN);
  e.resolveFixups();

  const code = e.bytes();
  const messageList = messages.finalize();
  // finalize() returns 1-based with placeholder at 0; resource builder wants 1..N.
  let payload: Uint8Array;
  try {
    payload = buildLogicResource(code, messageList.slice(1));
  } catch (error) {
    const at = tokens.find((token) => token.type === "string") ?? tokens[0]!;
    throw new AssemblerError(error instanceof Error ? error.message : String(error), at);
  }
  const result: AssembleResult = {
    payload,
    code,
    messages: messageList,
    diagnostics: e.warnings,
  };
  if (!opts.sourceMap) return result;
  return {
    ...result,
    sourceMap: {
      version: 1,
      source,
      profileId: profile.id,
      codeLength: code.length,
      entries: e.entries
        .sort((a, b) => a.pc - b.pc)
        .map((entry, emissionId) => ({ ...entry, emissionId })),
    },
  };
}
