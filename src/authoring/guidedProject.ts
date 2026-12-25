/**
 * Guided project operations: deterministic, provider-free edits a novice can
 * drive without typing code, over the one authoritative draft/document model.
 *
 * Each `prepare*` call reads the live draft once, computes complete detached
 * document changes against the exact current source, validates the merged
 * candidate through the shared compile/reference path, and returns a prepared
 * operation holding the consulted snapshot, the issued proposal, the affected
 * keys and the source ranges a "Show code" view reveals. Nothing is written:
 * the caller shows the preview, then `apply()` runs the issuing draft's own
 * atomic apply — one transaction, one undo step; stale, foreign and replayed
 * proposals are refused by the draft itself.
 *
 * Recognition is structural. A guided edit touches a room only when its
 * room-entry ego setup, command handler or annotated rule parses into exactly
 * the shape the edit replaces; anything else refuses with the affected range,
 * leaving custom code untouched. Emitted code is ordinary AGI source —
 * `said()`, `print()`, `posn()`/`new.room()`, `load.sound()`/`sound()` — that
 * LOGIC editor edits freely afterward. Guided metadata lives only in the
 * existing words/bindings/world documents and `// @rule` annotations; there is
 * no second serialized game model.
 */
import { systemOperand } from "../logic/systemNames.ts";
import { BASE_TEMPLATE_DEATH_TRACKS } from "./baseTemplate.ts";
import { openContainer } from "../container/container.ts";
import { AssemblerError } from "../logic/assembler.ts";
import { quoteLogicString } from "../logic/quote.ts";
import { matchDictionaryPhrase, parseWordsTok, type WordEntry } from "../logic/words.ts";
import { renderPicture } from "../picture/renderer.ts";
import { compilePictureSource } from "../picture/source.ts";
import { PROFILES, type AgiProfile, type ProfileId } from "../runtime/profile.ts";
import {
  doorWithinReach,
  reachableCells,
  standVerdict,
  walkableBounds,
  walkableMask,
} from "../runtime/walkable.ts";
import { createPictureSurface, type GameContainer } from "../types.ts";
import { buildView, parseView, type AgiView, type BuildViewInput } from "../view/view.ts";
import {
  createAuthoringState,
  validateAuthoringState,
  type AuthoringState,
  type BindingKind,
} from "./authoringState.ts";
import {
  actionsNamed,
  callArgSpan,
  flagRef,
  initBlocks,
  insertAtThenEnd,
  insertAtThenStart,
  insertBeforeFinalReturn,
  insertLinesEdit,
  isEgo,
  lineOf,
  lineRanges,
  lineStartOffset,
  linesText,
  messageDirectives,
  numRef,
  parseRoomSource,
  saidWordIds,
  spliceText,
  testConds,
  type ParsedRoom,
  type SplicedText,
  type TextEdit,
} from "./guidedSource.ts";
import {
  analyzeLogicSyntax,
  type Ref,
  type Stmt,
  type TestExpr,
  type Token,
} from "../logic/syntax.ts";
import { decodeLogicInsns } from "../logic/disassembler.ts";
import { actionSpec, conditionSpec, SAID_ANY_WORD, SAID_REST } from "../logic/opcodes.ts";
import { readInventoryObjects } from "./inventory.ts";
import {
  compileProjectDocuments,
  inventoryLimit,
  ProjectDocumentCompileError,
  readBindingsDocument,
} from "./projectDocuments.ts";
import type { ProjectDraft } from "./projectDraft.ts";
import { expandProjectLogic } from "./projectLogic.ts";
import { projectLogicReader } from "./projectLogicText.ts";
import { inspectProjectReferences } from "./projectReferences.ts";
import { inspectProjectSourceDependencies } from "./projectSourceDependencies.ts";
import { freeStateId } from "./resourceAllocation.ts";
import { occupiedProjectNumbers } from "./projectRenumber.ts";
import {
  BOILERPLATE_PART_LABEL,
  BOILERPLATE_PART_STEMS,
  gameOverSource,
  menusSource,
  scoreSource,
  TEMPLATE_COMMAND_WORDS,
  type BoilerplatePart,
} from "./boilerplateParts.ts";
// ---------- Public types ----------

export type GuidedOperationKind =
  | "add-room"
  | "place-ego"
  | "respond-to-command"
  | "connect-door"
  | "play-sound"
  | "add-boilerplate"
  | "add-item";

/** What the operations need beyond their arguments: draft, kept image, profile. */
export interface GuidedContext {
  readonly draft: ProjectDraft;
  /** The kept native file image this workspace's saved baseline reflects. */
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly profileId: ProfileId;
}

export type GuidedFailureCode =
  /** Malformed input values (bad coordinates, empty text, invalid ids). */
  | "invalid-input"
  /** A named resource, room, handler or document does not exist. */
  | "missing"
  /** A requested id or binding name is already taken. */
  | "occupied"
  /** The change would silently shadow or duplicate existing behavior. */
  | "conflict"
  /** The affected fragment is not a recognized shape; edit it as code. */
  | "custom-code"
  /** The affected document, or the merged result, does not compile. */
  | "uncompilable";

export interface GuidedLineRange {
  /** 1-based inclusive lines in the document's new text. */
  readonly start: number;
  readonly end: number;
}

export interface GuidedSourcePreview {
  readonly key: string;
  readonly lines: readonly GuidedLineRange[];
  /** The exact new text of those lines. */
  readonly text: string;
}

export interface GuidedChange {
  readonly key: string;
  readonly content: string | Uint8Array | null;
}

/** A prepared guided operation: reviewed preview + the issued draft proposal. */
export interface PreparedGuidedOperation {
  readonly ok: true;
  readonly kind: GuidedOperationKind;
  readonly label: string;
  /** The consulted base; the proposal is bound to it. */
  readonly snapshot: ReturnType<ProjectDraft["capture"]>;
  readonly proposal: ReturnType<ProjectDraft["propose"]>;
  /** Detached copies of the proposed document contents. */
  readonly changes: readonly GuidedChange[];
  /** Resource and auxiliary document keys this operation writes. */
  readonly affectedKeys: readonly string[];
  /** Exact new source ranges per edited document, for "Show code". */
  readonly showCode: readonly GuidedSourcePreview[];
  /** Where a door puts the hero: the spot asked for, or the place beside a door there. */
  readonly arrival?: Spot;
  /** What the form says beside its buttons; it stops nothing. */
  readonly note?: string;
  /** Commit through the issuing draft's atomic apply: one undoable transaction. */
  apply(): ReturnType<ProjectDraft["apply"]>;
}

/** A precise, typed reason an operation cannot be prepared. */
export interface GuidedRefusal {
  readonly ok: false;
  readonly kind: GuidedOperationKind;
  readonly label: string;
  readonly code: GuidedFailureCode;
  readonly message: string;
  /** The document and line range the refusal is about, when known. */
  readonly key?: string;
  readonly lines?: GuidedLineRange;
}

export type GuidedOutcome = PreparedGuidedOperation | GuidedRefusal;

// ---------- Internal plumbing ----------

type Bindings = AuthoringState["bindings"];
type World = AuthoringState["world"];
type Snapshot = ReturnType<ProjectDraft["capture"]>;

interface Spot {
  readonly x: number;
  readonly y: number;
}

interface RuleBox {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

const RULE_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const BINDING_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const RULE_DIRECTIVE = /^\/\/\s*@(rule|end)(?=\s|$)(.*)$/;
const RULE_LABEL = /^"(?:[^"\\]|\\.)*"/;

function refuse(
  kind: GuidedOperationKind,
  label: string,
  code: GuidedFailureCode,
  message: string,
  key?: string,
  lines?: GuidedLineRange,
): GuidedRefusal {
  return {
    ok: false,
    kind,
    label,
    code,
    message,
    ...(key !== undefined ? { key } : {}),
    ...(lines !== undefined ? { lines } : {}),
  };
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

// ---------- The consulted image ----------

/** Everything a prepare step reads, decoded once from the consulted snapshot. */
interface GuidedImage {
  readonly snapshot: Snapshot;
  readonly documents: Record<string, string | Uint8Array>;
  readonly bindings: Bindings;
  readonly world: World;
  readonly words: WordEntry[];
  readonly dictionary: ReadonlyMap<string, number>;
  readonly profile: AgiProfile;
  readonly savedContainer: GameContainer;
}

function readJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function readWordDocument(content: string | Uint8Array | undefined): WordEntry[] {
  if (content === undefined) return [];
  if (typeof content === "string") {
    const parsed = readJson(content);
    if (!Array.isArray(parsed)) throw new Error("The words document is not [word, id] pairs.");
    return parsed.map((entry) => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Number.isInteger(entry[1]))
        throw new Error("The words document is not [word, id] pairs.");
      return { word: entry[0] as string, id: entry[1] as number };
    });
  }
  return parseWordsTok(content).map(({ word, id }) => ({ word, id }));
}

function readWorldDocument(content: string | Uint8Array | undefined): World {
  if (content === undefined) return createAuthoringState().world;
  if (typeof content !== "string") throw new Error("The world document is not JSON text.");
  return validateAuthoringState({ version: 1, bindings: {}, world: readJson(content) }).world;
}

function readBindings(content: string | Uint8Array | undefined): Bindings {
  if (content === undefined) return {};
  if (typeof content !== "string") throw new Error("The bindings document is not JSON text.");
  return readBindingsDocument(content);
}

function consult(
  ctx: GuidedContext,
  kind: GuidedOperationKind,
  label: string,
): GuidedImage | GuidedRefusal {
  const profile = PROFILES[ctx.profileId];
  if (!profile)
    return refuse(kind, label, "invalid-input", `Unknown build profile: ${ctx.profileId}`);
  const snapshot = ctx.draft.capture();
  const documents: Record<string, string | Uint8Array> = Object.create(null);
  for (const key of snapshot.keys) documents[key] = snapshot.read(key)!.content;
  let bindings: Bindings;
  let world: World;
  let words: WordEntry[];
  try {
    bindings = readBindings(documents["bindings"]);
  } catch (error) {
    return refuse(
      kind,
      label,
      "uncompilable",
      error instanceof Error ? error.message : String(error),
      "bindings",
    );
  }
  try {
    world = readWorldDocument(documents["world"]);
  } catch (error) {
    return refuse(
      kind,
      label,
      "uncompilable",
      error instanceof Error ? error.message : String(error),
      "world",
    );
  }
  try {
    words = readWordDocument(documents["words"]);
  } catch (error) {
    return refuse(
      kind,
      label,
      "uncompilable",
      error instanceof Error ? error.message : String(error),
      "words",
    );
  }
  const savedContainer = openContainer(
    new Map(Object.entries(ctx.files).map(([name, bytes]) => [name, new Uint8Array(bytes)])),
    { profile },
  );
  return {
    snapshot,
    documents,
    bindings,
    world,
    words,
    dictionary: new Map(words.map((entry) => [entry.word, entry.id])),
    profile,
    savedContainer,
  };
}

// ---------- Allocation (draft-aware, real context) ----------

/**
 * Numbers already spoken for: draft document keys, named binding reservations,
 * kept indexed resources, compiled references, and references inside in-flight
 * draft sources (scanned with the recoverable analyzer, so an unfinished room
 * cannot quietly lose an id another draft already names).
 */
function occupiedResourceIds(img: GuidedImage, kind: "logic" | "picture" | "view" | "sound") {
  const used = new Set<number>();
  const docRef = new RegExp(`^${kind}:(\\d+)$`);
  for (const key of img.snapshot.keys) {
    const match = docRef.exec(key);
    if (match) used.add(Number(match[1]));
  }
  for (const binding of Object.values(img.bindings))
    if (binding.kind === kind) used.add(binding.num);
  for (let num = 0; num < 256; num++) {
    try {
      if (img.savedContainer.getResource(kind, num)) used.add(num);
    } catch {
      used.add(num);
    }
  }
  const analysis = inspectProjectReferences({
    container: img.savedContainer,
    profile: img.profile,
    bindings: img.bindings,
  });
  for (const reference of analysis.references)
    if (reference.target.kind === kind && "num" in reference.target) used.add(reference.target.num);
  const numbers = img.bindings;
  for (const key of img.snapshot.keys) {
    if (!key.startsWith("logic:")) continue;
    const source = img.documents[key];
    if (typeof source !== "string") continue;
    const dependencies = inspectProjectSourceDependencies({
      source,
      profile: img.profile,
      bindings: numbers,
    });
    for (const dependency of dependencies.dependencies) {
      const match = docRef.exec(dependency);
      if (match) used.add(Number(match[1]));
    }
  }
  return used;
}

function allocateResourceId(
  img: GuidedImage,
  kind: "logic" | "picture" | "sound",
  requested: number | undefined,
  label: string,
  opKind: GuidedOperationKind,
): { id: number } | GuidedRefusal {
  const used = occupiedResourceIds(img, kind);
  if (requested === undefined)
    for (const number of occupiedProjectNumbers(img.documents, kind, img.profile)) used.add(number);
  if (requested !== undefined) {
    if (!intIn(requested, 1, 255))
      return refuse(
        opKind,
        label,
        "invalid-input",
        `${kind.toUpperCase()} id must be an integer from 1 to 255.`,
      );
    if (used.has(requested))
      return refuse(
        opKind,
        label,
        "occupied",
        `${kind.toUpperCase()} ${requested} is already a document, reservation or reference.`,
        `${kind}:${requested}`,
      );
    return { id: requested };
  }
  // Resources use the lowest free slot, including 255.
  for (let candidate = 1; candidate <= 255; candidate++)
    if (!used.has(candidate)) return { id: candidate };
  return refuse(opKind, label, "occupied", `No free ${kind.toUpperCase()} ids remain.`);
}

const INDIRECT_VAR_OPS: Record<string, boolean> = {
  lindirectn: true,
  lindirectv: true,
  rindirect: true,
};
const INDIRECT_FLAG_OPS: Record<string, boolean> = {
  "set.v": true,
  "reset.v": true,
  "toggle.v": true,
  "isset.v": true,
};

interface SourceStateUse {
  readonly vars: Set<number>;
  readonly flags: Set<number>;
  readonly indirectVar: boolean;
  readonly indirectFlag: boolean;
  /** A state operand could not be classified; the free-slot proof failed. */
  readonly unprovable: boolean;
}

/**
 * Variable and flag slots a draft logic source actually uses, read through
 * the language's own operand semantics — never a spelling guess. The source
 * is expanded exactly like `compileProjectLogic` (external bindings become
 * `#define` lines that a local `#define` shadows) and parsed with the
 * recoverable strict parser, so references are resolved the way the assembler
 * resolves them: numbers, `v/f/o/m/s` sigils, and `#define` names. Each
 * operand position is then classified by the profile's opcode table —
 * `assignn(32, 7)` reserves variable 32 while the immediate `7`, a `posn`
 * coordinate, a `print(m32)` message slot, or a `v33` used as a resource
 * operand stays untouched; `%v`/`%o` reads inside message strings reserve
 * their variable. Indirect state ops keep their refusal. Whatever the strict
 * grammar could not recover (fragment operands, undeclared names, unclosed
 * calls, out-of-range indexes) marks the source unprovable, which the caller
 * turns into a precise refusal instead of a guess.
 */
function sourceStateUse(
  source: string,
  bindings: Readonly<Record<string, { readonly num: number }>>,
  profile: AgiProfile,
): SourceStateUse {
  const vars = new Set<number>();
  const flags = new Set<number>();
  let indirectVar = false;
  let indirectFlag = false;
  let unprovable = false;
  const put = (into: Set<number>, num: number) => {
    if (num <= 255) into.add(num);
    else unprovable = true;
  };
  let analysis;
  try {
    const expansion = expandProjectLogic(source, bindings, true);
    analysis = analyzeLogicSyntax(expansion.prelude + source);
  } catch {
    // Unlexable draft text: every slot is suspect.
    const all = new Set([...Array(224).keys()].map((i) => i + 32));
    return {
      vars: all,
      flags: new Set(all),
      indirectVar: true,
      indirectFlag: true,
      unprovable: true,
    };
  }
  const visitArgs = (name: string, args: readonly Ref[]) => {
    const spec = actionSpec(name, profile) ?? conditionSpec(name);
    if (spec === undefined) {
      // Unknown call: sigil refs still name state; positions for the rest
      // cannot be proven.
      for (const arg of args) {
        if (arg.kind === "v") vars.add(arg.index);
        else if (arg.kind === "f") flags.add(arg.index);
        else unprovable = true;
      }
      return;
    }
    // said() args are word ids/strings — emitted bytes, never state reads.
    if (spec.name === "said") return;
    if (INDIRECT_VAR_OPS[name]) indirectVar = true;
    if (INDIRECT_FLAG_OPS[name]) indirectFlag = true;
    for (const [index, arg] of args.entries()) {
      const operand = spec.operands[index];
      if (operand === "var" || operand === "flag") {
        // refByte semantics: any non-string ref emits its index/value byte.
        const into = operand === "var" ? vars : flags;
        if (arg.kind === "num") put(into, arg.value);
        else if (arg.kind === "str") unprovable = true;
        else put(into, arg.index);
      } else if (operand === undefined && (arg.kind === "v" || arg.kind === "f")) {
        // Extra args never emit (the assembler rejects the count), but a
        // sigil still names a slot.
        (arg.kind === "v" ? vars : flags).add(arg.index);
      }
    }
    // A short call that is missing a var/flag operand hides a slot the
    // author has not finished typing.
    for (let i = args.length; i < spec.operands.length; i++) {
      const operand = spec.operands[i];
      if (operand === "var" || operand === "flag") unprovable = true;
    }
  };
  const visitTest = (expr: TestExpr) => {
    if (expr.type === "cond") visitArgs(expr.name, expr.args);
    else if (expr.type === "and" || expr.type === "or") expr.parts.forEach(visitTest);
    else visitTest(expr.inner);
  };
  const visitStmts = (stmts: readonly Stmt[]) => {
    for (const stmt of stmts) {
      if (stmt.type === "action") visitArgs(stmt.name, stmt.args);
      else if (stmt.type === "if") {
        visitTest(stmt.test);
        visitStmts(stmt.then);
        if (stmt.else_) visitStmts(stmt.else_);
      }
    }
  };
  visitStmts(analysis.program);
  // %v/%o reads inside every message string (#message bodies and inline
  // "..." args alike) touch variables the operands never mention.
  for (const token of analysis.tokens) {
    if (token.type !== "string") continue;
    for (const match of token.text.matchAll(/%[vo](\d{1,3})/g)) vars.add(Number(match[1]));
  }
  if (analysis.diagnostics.length > 0)
    salvageStateUse(analysis.tokens, vars, flags, profile, () => (unprovable = true));
  return { vars, flags, indirectVar, indirectFlag, unprovable };
}

/**
 * Second pass over a source the strict parser could not fully recover:
 * operand positions inside dropped fragments still contribute known state —
 * a truncated `assignn(32,` keeps variable 32 occupied and the unclosed call
 * marks the source unprovable. Names resolve through the `#define` entries
 * the expansion produced, exactly the parser's own rule (first definition
 * wins, number values only).
 */
function salvageStateUse(
  tokens: readonly Token[],
  vars: Set<number>,
  flags: Set<number>,
  profile: AgiProfile,
  markUnprovable: () => void,
): void {
  const defines = new Map<string, number>();
  for (const [index, token] of tokens.entries()) {
    if (
      token.type === "directive" &&
      token.text === "#define" &&
      tokens[index + 1]?.type === "ident" &&
      tokens[index + 2]?.type === "number" &&
      !defines.has(tokens[index + 1]!.text)
    ) {
      const num = Number(tokens[index + 2]!.text);
      if (num <= 255) defines.set(tokens[index + 1]!.text, num);
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type !== "ident") continue;
    const spec = actionSpec(token.text, profile) ?? conditionSpec(token.text);
    if (spec === undefined || spec.operands.length === 0) continue;
    if (tokens[i + 1]?.type !== "punct" || tokens[i + 1]!.text !== "(") continue;
    let cursor = i + 2;
    let index = 0;
    let closed = false;
    while (cursor < tokens.length) {
      let depth = 0;
      let end = cursor;
      while (end < tokens.length) {
        const t = tokens[end]!;
        if (t.type === "punct" && t.text === "(") depth++;
        else if (t.type === "punct" && t.text === ")") {
          if (depth === 0) break;
          depth--;
        } else if (t.type === "punct" && t.text === "," && depth === 0) break;
        end++;
      }
      const arg = tokens.slice(cursor, end);
      const operand = spec.operands[index];
      if (operand === "var" || operand === "flag") {
        const into = operand === "var" ? vars : flags;
        if (arg.length === 1) {
          const only = arg[0]!;
          if (only.type === "number") {
            const num = Number(only.text);
            if (num <= 255) into.add(num);
            else markUnprovable();
          } else if (only.type === "ident") {
            const sigil = /^[vfoms](\d{1,3})$/.exec(only.text);
            const num = sigil ? Number(sigil[1]) : defines.get(only.text);
            if (num !== undefined && num <= 255) into.add(num);
            else markUnprovable();
          } else markUnprovable();
        } else markUnprovable();
      }
      index++;
      if (end >= tokens.length) break;
      if (tokens[end]!.text === ")") {
        closed = true;
        i = end;
        break;
      }
      cursor = end + 1;
    }
    if (!closed) markUnprovable();
  }
}

/**
 * One fresh flag/variable number through the real allocation context: the
 * compiled image's operand scan plus an operand-aware scan over draft logic
 * sources the image cannot see.
 */
function allocateState(
  img: GuidedImage,
  label: string,
  kind: GuidedOperationKind,
  stateKind: "flag" | "variable",
  inFlight: Bindings,
): { num: number } | GuidedRefusal {
  const named = new Set<number>();
  let byNumber = false;
  for (const key of img.snapshot.keys) {
    if (!key.startsWith("logic:")) continue;
    const source = img.documents[key];
    if (typeof source !== "string") continue;
    const found = sourceStateUse(source, inFlight, img.profile);
    for (const num of stateKind === "flag" ? found.flags : found.vars) named.add(num);
    if (found.unprovable)
      return refuse(
        kind,
        label,
        "custom-code",
        `LOGIC ${key.slice(6)} has a mistake. Fix it, then try again.`,
        key,
      );
    byNumber ||= stateKind === "flag" ? found.indirectFlag : found.indirectVar;
  }
  const context = {
    container: img.savedContainer,
    profile: img.profile,
    dictionary: img.dictionary,
    bindings: inFlight,
  };
  try {
    const num = freeStateId(context, stateKind, { named, byNumber });
    if (num !== undefined) return { num };
  } catch (error) {
    return refuse(kind, label, "occupied", error instanceof Error ? error.message : String(error));
  }
  return refuse(
    kind,
    label,
    "occupied",
    `This game uses all its ${stateKind}s. Take one out of a LOGIC, then try again.`,
  );
}

// ---------- `// @rule` annotation scanning ----------

interface RoomRule {
  readonly id: string;
  readonly label: string;
  readonly kind: "exit" | "region";
  readonly item: string | null;
  /** 1-based line of the `@rule` directive. */
  readonly openLine: number;
  /** 1-based line of the `@end`; one past the last line when unterminated. */
  readonly closeLine: number;
  readonly terminated: boolean;
}

/** The room's annotated rules; a blocker message mirrors the document diagnostics. */
function scanRules(source: string): { rules: RoomRule[]; blocker: string | null } {
  const lines = source.split("\n");
  const rules: RoomRule[] = [];
  const seen = new Set<string>();
  let blocker: string | null = null;
  let open: Omit<RoomRule, "closeLine" | "terminated"> | null = null;
  let rejectedOpen = false;
  for (let i = 0; i < lines.length; i++) {
    const match = RULE_DIRECTIVE.exec(lines[i]!.trim());
    if (!match) continue;
    if (match[1] === "end") {
      if (match[2]!.trim() !== "") continue;
      if (open) {
        rules.push({ ...open, closeLine: i + 1, terminated: true });
        open = null;
      } else if (rejectedOpen) {
        rejectedOpen = false;
      }
      continue;
    }
    const rest = match[2]!.trim();
    const [id = ""] = rest.split(/\s+/);
    const tail = rest.slice(id.length).trimStart();
    const quoted = RULE_LABEL.exec(tail);
    let label: unknown;
    try {
      label = quoted ? JSON.parse(quoted[0]) : undefined;
    } catch {
      label = undefined;
    }
    const fields = quoted ? tail.slice(quoted[0].length).trim().split(/\s+/) : [];
    const kindName = fields[0] ?? "";
    const itemField = fields[1];
    const item = itemField === undefined ? null : (/^item=(.*)$/.exec(itemField)?.[1] ?? null);
    const labelText = typeof label === "string" ? label : "";
    const valid =
      RULE_ID.test(id) &&
      labelText.trim() !== "" &&
      (kindName === "exit" || kindName === "region") &&
      fields.length <= 2 &&
      (item === null || RULE_ID.test(item));
    if (open !== null) {
      blocker ??= `nested rule annotation inside '${open.id}' (line ${i + 1})`;
      continue;
    }
    if (!valid) {
      rejectedOpen = true;
      continue;
    }
    if (seen.has(id)) {
      blocker ??= `duplicate rule id '${id}' (line ${i + 1})`;
      rejectedOpen = true;
      continue;
    }
    seen.add(id);
    open = { id, label: labelText, kind: kindName as "exit" | "region", item, openLine: i + 1 };
  }
  if (open !== null) {
    blocker ??= `rule '${open.id}' has no @end (line ${open.openLine})`;
    rules.push({ ...open, closeLine: lines.length + 1, terminated: false });
  }
  return { rules, blocker };
}

// ---------- Structural recognizers on the parsed program ----------

/** The top-level statement inside an annotated rule span, when exactly one. */
function statementInRule(room: ParsedRoom, rule: RoomRule): Stmt | null {
  const inSpan = room.program.filter(
    (stmt) =>
      lineOf(room.source, stmt.tok.start - room.base) > rule.openLine &&
      lineOf(room.source, stmt.end - room.base) < rule.closeLine,
  );
  return inSpan.length === 1 ? inSpan[0]! : null;
}

/**
 * The canonical door-exit shape — `if (posn(o0,…)[ && isset(F)]) { new.room(D); }` —
 * over the parsed program, with or without an annotation.
 */
function doorExitOf(stmt: Stmt): { box: RuleBox; destination: number } | null {
  if (stmt.type !== "if" || stmt.else_ !== null || stmt.then.length !== 1) return null;
  const go = stmt.then[0]!;
  if (go.type !== "action" || go.name !== "new.room" || go.args.length !== 1) return null;
  const destination = numRef(go.args[0]);
  if (destination === null || destination < 1 || destination > 255) return null;
  const terms = stmt.test.type === "and" ? stmt.test.parts : [stmt.test];
  const box = boxOf(terms[0]);
  if (!box || terms.length > 2) return null;
  if (terms.length === 2) {
    const guard = terms[1]!;
    const inner = guard.type === "not" ? guard.inner : guard;
    if (inner.type !== "cond" || inner.name !== "isset" || inner.args.length !== 1) return null;
    if ((flagRef(inner.args[0]) ?? numRef(inner.args[0])) === null) return null;
    if (guard.type === "not") return null; // a door needs the flag set, not clear
  }
  return { box, destination };
}

function boxOf(test: TestExpr | undefined): RuleBox | null {
  if (!test || test.type !== "cond" || test.name !== "posn" || test.args.length !== 5) return null;
  if (!isEgo(test.args[0])) return null;
  const x1 = numRef(test.args[1]);
  const y1 = numRef(test.args[2]);
  const x2 = numRef(test.args[3]);
  const y2 = numRef(test.args[4]);
  if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
  return { x1, y1, x2, y2 };
}

/**
 * The canonical region shape — `if (!isset(F) && posn(o0,…)[ && Cs]) { set(F); [print(…)] }` —
 * returning the latch flag number, or null for anything else.
 */
function regionFlagOf(stmt: Stmt): number | null {
  if (stmt.type !== "if" || stmt.else_ !== null) return null;
  const [set, print, ...rest] = stmt.then;
  if (rest.length > 0 || set?.type !== "action" || set.name !== "set" || set.args.length !== 1)
    return null;
  if (print !== undefined && (print.type !== "action" || print.name !== "print")) return null;
  const flag = flagRef(set.args[0]) ?? numRef(set.args[0]);
  if (flag === null) return null;
  const terms = stmt.test.type === "and" ? stmt.test.parts : [stmt.test];
  const latch = terms[0];
  if (latch?.type !== "not" || latch.inner.type !== "cond" || latch.inner.name !== "isset")
    return null;
  const latchFlag = flagRef(latch.inner.args[0]) ?? numRef(latch.inner.args[0]);
  if (latchFlag !== flag) return null;
  if (boxOf(terms[1]!) === null) return null;
  for (const term of terms.slice(2)) {
    const inner = term.type === "not" ? term.inner : term;
    if (inner.type !== "cond" || inner.name !== "isset" || inner.args.length !== 1) return null;
    if ((flagRef(inner.args[0]) ?? numRef(inner.args[0])) === null) return null;
  }
  return flag;
}

/** A flag's source spelling: the single flag binding at its number, else fN. */
function flagText(img: GuidedImage, num: number): string {
  const names = Object.keys(img.bindings).filter(
    (name) => img.bindings[name]!.kind === "flag" && img.bindings[name]!.num === num,
  );
  return names.length === 1 ? names[0]! : `f${num}`;
}

// ---------- Room-entry ego setup ----------

type IfStmt = Stmt & { type: "if" };
type ActionStmt = Stmt & { type: "action" };

interface EgoSetup {
  readonly init: IfStmt;
  readonly setView: ActionStmt | null;
  readonly position: ActionStmt | null;
  readonly draw: ActionStmt | null;
  readonly horizon: number | "dynamic";
  readonly loadViews: readonly ActionStmt[];
  readonly setLoops: readonly ActionStmt[];
}

type EgoRecognition = { ok: true; setup: EgoSetup } | { ok: false; problem: string };

/**
 * Exactly one `if (isset(new_room))` block with at most one literal ego
 * set.view/position/draw. Anything else — a missing setup, a doubled
 * statement, a computed variant — is a problem to refuse on, not to guess at.
 */
function recognizeEgoSetup(room: ParsedRoom): EgoRecognition {
  const inits = initBlocks(room.program);
  if (inits.length === 0)
    return { ok: false, problem: "the room does not have one clear starting section" };
  if (inits.length > 1)
    return { ok: false, problem: "the room has more than one starting section" };
  const init = inits[0]!;
  const body = init.then;
  const setViews = actionsNamed(body, "set.view").filter((s) => isEgo(s.args[0]));
  const positions = actionsNamed(body, "position").filter((s) => isEgo(s.args[0]));
  const draws = actionsNamed(body, "draw").filter((s) => isEgo(s.args[0]));
  if (setViews.length > 1)
    return { ok: false, problem: "the hero's VIEW is chosen more than once" };
  if (positions.length > 1) return { ok: false, problem: "the hero is placed more than once" };
  if (draws.length > 1) return { ok: false, problem: "the hero is drawn more than once" };
  if (
    actionsNamed(body, "position.v").some((s) => isEgo(s.args[0])) ||
    actionsNamed(body, "set.view.v").some((s) => isEgo(s.args[0])) ||
    actionsNamed(body, "load.view.v").length > 0
  )
    return { ok: false, problem: "the hero setup uses variables" };
  const setView = setViews[0] ?? null;
  const position = positions[0] ?? null;
  const draw = draws[0] ?? null;
  const horizons = actionsNamed(body, "set.horizon");
  let horizon: number | "dynamic" = 36; // the interpreter's default
  if (horizons.length === 1) {
    const value = numRef(horizons[0]!.args[0]);
    horizon = value === null ? "dynamic" : value;
  } else if (horizons.length > 1) {
    horizon = "dynamic";
  }
  return {
    ok: true,
    setup: {
      init,
      setView,
      position,
      draw,
      horizon,
      loadViews: actionsNamed(body, "load.view"),
      setLoops: actionsNamed(body, "set.loop").filter((s) => isEgo(s.args[0])),
    },
  };
}

/** Another screen object than the hero, named by its number. */
function otherObject(ref: Ref | undefined): boolean {
  return (ref?.kind === "o" && ref.index > 0) || (numRef(ref) ?? 0) > 0;
}

/** An untouched entry has no hero setup, even in nested hand-written branches. */
function actorFreeEntry(stmts: readonly Stmt[], profile: AgiProfile): boolean {
  for (const stmt of stmts) {
    if (stmt.type === "if") {
      if (!actorFreeEntry(stmt.then, profile) || !actorFreeEntry(stmt.else_ ?? [], profile))
        return false;
    } else if (stmt.type === "action") {
      const spec = actionSpec(stmt.name, profile);
      if (
        spec?.operands.some((kind, at) => kind === "object" && !otherObject(stmt.args[at])) ||
        [
          "unanimate.all",
          "discard.view",
          "discard.view.v",
          "program.control",
          "player.control",
          "call",
          "call.v",
        ].includes(stmt.name)
      )
        return false;
    }
  }
  return true;
}

/** A room whose LOGIC draws its picture and puts nobody in it, such as one just added. */
export function roomWithoutEgo(
  source: string,
  bindings: string | undefined,
  profile: AgiProfile,
): boolean {
  try {
    const { program } = parseRoomSource(source, readBindings(bindings));
    return initBlocks(program).length === 1 && actorFreeEntry(program, profile);
  } catch {
    return false;
  }
}

/** Widest/tallest cel of a parsed view: the footprint ego can occupy. */
function footprint(view: AgiView): { width: number; height: number } | null {
  let width = 0;
  let height = 0;
  for (const loop of view.loops)
    for (const cel of loop.cels) {
      width = Math.max(width, cel.width);
      height = Math.max(height, cel.height);
    }
  return width === 0 || height === 0 ? null : { width, height };
}

/** Parse a view document (JSON source or retained bytes) or the kept payload. */
function viewOf(img: GuidedImage, num: number): AgiView | null {
  const doc = img.documents[`view:${num}`];
  try {
    if (typeof doc === "string")
      return parseView(buildView(readJson(doc) as BuildViewInput, img.profile), img.profile);
    if (doc instanceof Uint8Array) return parseView(doc, img.profile);
    const payload = img.savedContainer.getResource("view", num);
    return payload ? parseView(payload, img.profile) : null;
  } catch {
    return null;
  }
}

/** The picture a recognized init draws, resolved through assignn locals. */
function roomPicture(room: ParsedRoom, init: IfStmt): number | null {
  const locals = new Map<number, number>();
  for (const stmt of actionsNamed(init.then, "assignn")) {
    const target = stmt.args[0];
    const value = numRef(stmt.args[1]);
    if (stmt.args.length === 2 && target?.kind === "v" && value !== null)
      locals.set(target.index, value);
  }
  for (const stmt of actionsNamed(init.then, "draw.pic")) {
    const arg = stmt.args[0];
    if (arg?.kind === "v") {
      const pic = locals.get(arg.index);
      if (pic !== undefined) return pic;
    }
    const literal = numRef(arg);
    if (literal !== null) return literal;
  }
  return null;
}

/** Priority surface of a picture payload, or null when it cannot render. */
function pictureSurface(img: GuidedImage, num: number): Uint8Array | null {
  try {
    let payload: Uint8Array | null = null;
    const doc = img.documents[`picture:${num}`];
    if (doc instanceof Uint8Array) payload = doc;
    else if (typeof doc === "string")
      payload = compilePictureSource(doc, { profile: img.profile }).bytes;
    else payload = img.savedContainer.getResource("picture", num);
    if (!payload) return null;
    const surface = createPictureSurface();
    renderPicture(payload, surface, { profile: img.profile });
    return surface.priority;
  } catch {
    return null;
  }
}

/** Whether a walk barrier of the picture runs under a cel this wide. */
function onBarrier(img: GuidedImage, pic: number, x: number, y: number, width: number): boolean {
  const row = pictureSurface(img, pic)?.subarray(y * 160 + x, y * 160 + Math.min(x + width, 160));
  return row?.some((value) => value <= 1) ?? false;
}

// ---------- Command words ----------

/** Command text → bounded lowercase dictionary tokens (the write_room spelling). */
function normalizeCommand(raw: string): string[] | null {
  const command = raw
    .toLowerCase()
    .replace(/['`\-“”‘’"]/g, "")
    .replace(/[ ,.?!();:[\]{}]+/g, " ")
    .trim();
  const tokens = command.split(" ").filter((token) => token.length > 0);
  if (tokens.length === 0 || tokens.length > 10) return null;
  if (tokens.some((word) => !/^[a-z][a-z0-9]*$/.test(word))) return null;
  return tokens;
}

/** Words without a meaning of their own: a game that does not know them yet learns to skip them. */
const SMALL_WORDS = /^(a|an|at|my|of|the|to)$/;

/**
 * Resolve command tokens to retained word text, registering unknown words at
 * the next free id (from 100, skipping 0/1/9999 and every existing id).
 */
function commandWordIds(
  tokens: readonly string[],
  entries: WordEntry[],
  dictionary: Map<string, number>,
): { retained: string[]; added: WordEntry[] } | "ignored" | "exhausted" {
  const usedIds = new Set([...dictionary.values(), 0, 1, 9999]);
  let nextWord = 100;
  const added: WordEntry[] = [];
  const retained: string[] = [];
  for (let index = 0; index < tokens.length;) {
    const match = matchDictionaryPhrase(tokens, index, dictionary);
    index += match.length;
    let { id } = match;
    if (id === undefined) {
      if (SMALL_WORDS.test(match.text)) id = 0;
      else {
        while (nextWord <= 65535 && usedIds.has(nextWord)) nextWord++;
        if (nextWord > 65535) return "exhausted";
        id = nextWord++;
      }
      dictionary.set(match.text, id);
      const entry = { word: match.text, id };
      entries.push(entry);
      added.push(entry);
    }
    if (id !== 0) retained.push(match.text);
  }
  if (retained.length === 0) return "ignored";
  return { retained, added };
}

const UNSAYABLE = "Response must be 1 to 512 displayable characters.";
function sayable(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    text.length <= 512 &&
    ![...text].some((ch) => ch.codePointAt(0)! > 0xff)
  );
}

// ---------- Emission helpers ----------

function bindingsDocument(bindings: Bindings): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(bindings)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, binding]) => [name, { ...binding }]),
    ),
  );
}

function worldDocument(world: World): string {
  return JSON.stringify(world);
}

function wordsDocument(entries: readonly WordEntry[]): string {
  return JSON.stringify(entries.map(({ word, id }) => [word, id]));
}

function boxValid(box: RuleBox): boolean {
  return (
    intIn(box.x1, 0, 159) &&
    intIn(box.x2, 0, 159) &&
    intIn(box.y1, 0, 167) &&
    intIn(box.y2, 0, 167) &&
    box.x1 <= box.x2 &&
    box.y1 <= box.y2
  );
}

function insideBox(x: number, y: number, box: RuleBox): boolean {
  return x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;
}

/** Actions that take the hero past the walls of the room's one picture. */
const PASSES_WALLS =
  /^(move\.obj|reposition|position\.v|step\.size|set\.priority|ignore\.blocks|overlay\.pic)/;

/**
 * The box as the hero of the room can walk into it, or null when walls keep him out of all of it.
 * A room without a hero gets the game's first VIEW, as Place hero does. A box stays as drawn where
 * the LOGIC changes the hero's VIEW or holds his loop: his size at the door is not known then.
 */
function doorFor(env: Env, room: ParsedRoom, drawn: RuleBox): RuleBox | null {
  const actions = everyStatement(room.program);
  const hero = (name: string) => actionsNamed(actions, name).filter(({ args }) => isEgo(args[0]));
  const views = new Set(hero("set.view").map(({ args }) => numRef(args[1])));
  if (views.size > 1 || hero("set.view.v").length + hero("fix.loop").length > 0) return drawn;
  const drawings = Object.keys(env.documents).filter((key) => key.startsWith("view:"));
  const first = Math.min(...drawings.map((key) => Number(key.slice(5))));
  const loops = viewOf(env, [...views][0] ?? first)?.loops;
  const entry = recognizeEgoSetup(room);
  if (!loops?.length || !entry.ok || entry.setup.horizon === "dynamic") return drawn;
  const { init, position } = entry.setup;
  const horizon = hero("ignore.horizon").length > 0 ? null : entry.setup.horizon;
  // Loop 0 walks right and loop 3 away.
  const box = doorWithinReach(drawn, {
    egoWidth: Math.max(...loops[0]!.cels.map((cel) => cel.width)),
    egoHeight: Math.max(...(loops[3] ?? loops[0]!).cels.map((cel) => cel.height)),
    horizon,
  });
  // Walls rule a box out only if this LOGIC alone, on every way in, places the hero.
  const always = room.program.filter(({ type }) => type === "action");
  const elsewhere = [...everyStatement(init.then), ...always].some((stmt) =>
    /^(return|goto|call(\.v)?)$/.test("name" in stmt ? stmt.name : stmt.type),
  );
  if (!position || elsewhere) return box;
  const pic = roomPicture(room, init);
  const priority = pic === null ? null : pictureSurface(env, pic);
  const pictures = actionsNamed(actions, "draw.pic").length;
  if (
    !priority ||
    pictures > 1 ||
    actions.some((stmt) => "name" in stmt && PASSES_WALLS.test(stmt.name)) ||
    actionsNamed(actions, "set.horizon").some((stmt) => !init.then.includes(stmt))
  )
    return box;
  const cels = loops.flatMap((loop) => loop.cels);
  const open = walkableMask({
    priority,
    egoWidth: Math.min(...cels.map((cel) => cel.width)),
    egoHeight: Math.min(...cels.map((cel) => cel.height)),
    observeBlocks: true,
    waterGate: null,
    horizon,
  });
  const starts = hero("position").map(({ args }) => numRef(args[2])! * 160 + numRef(args[1])!);
  if (!starts.every((cell) => open[cell])) return box;
  const reached = reachableCells(starts, 1, (cell) => open[cell] === 1);
  return reached.some((hit, cell) => hit && insideBox(cell % 160, Math.floor(cell / 160), box))
    ? box
    : null;
}

/** The plain numbers of a `position`, or null when it has none. */
function spotOf(position: ActionStmt | null): Spot | null {
  const x = numRef(position?.args[1]);
  const y = numRef(position?.args[2]);
  return x === null || y === null ? null : { x, y };
}

/**
 * Where the hero comes in: the spot itself or, when he would stand in a door there and leave again
 * at once, straight out of the door to the side where he can walk furthest. `added` is a door the
 * LOGIC does not have yet, and then the only one that moves him.
 */
function besideDoors(env: Env, room: ParsedRoom, spot: Spot, added?: RuleBox, view?: number): Spot {
  const entry = recognizeEgoSetup(room);
  if (!entry.ok) return spot;
  const { init, setView, horizon } = entry.setup;
  const hero = viewOf(env, view ?? numRef(setView?.args[1]) ?? 0);
  const { width, height } = (hero && footprint(hero)) ?? { width: 1, height: 1 };
  const feet = {
    egoWidth: width,
    egoHeight: height,
    horizon: horizon === "dynamic" ? null : horizon,
  };
  // The engine moves a hero from beyond these lines onto them.
  const { minY, maxX } = walkableBounds(feet);
  const x = Math.min(spot.x, maxX);
  const y = Math.max(spot.y, minY);
  const doors = room.program.flatMap((stmt) => doorExitOf(stmt)?.box ?? []);
  if (!(added ? [added] : doors).some((box) => insideBox(x, y, box))) return spot;
  if (added) doors.push(added);
  const pic = roomPicture(room, init);
  const ground = {
    ...feet,
    priority: (pic === null ? null : pictureSurface(env, pic)) ?? createPictureSurface().priority,
    observeBlocks: true,
    waterGate: null,
  };
  let beside = spot;
  let furthest = 0;
  for (const [dx, dy] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    let steps = 0;
    const inDoor = () => doors.some((box) => insideBox(x + dx * steps, y + dy * steps, box));
    while (inDoor()) steps++;
    const out = { x: x + dx * steps, y: y + dy * steps };
    const first = steps;
    while (!inDoor() && standVerdict(ground, x + dx * steps, y + dy * steps) === "ok") steps++;
    if (steps - first > furthest) {
      furthest = steps - first;
      beside = out;
    }
  }
  return beside;
}

/** A free rule id below the given stem (`stem`, `stem-2`, …). */
function freeRuleId(rules: readonly RoomRule[], stem: string): string | null {
  const taken = new Set(rules.map((rule) => rule.id));
  if (!taken.has(stem)) return stem;
  for (let n = 2; n < 100; n++) if (!taken.has(`${stem}-${n}`)) return `${stem}-${n}`;
  return null;
}

// ---------- Preparation core ----------

interface Env extends GuidedImage {
  readonly kind: GuidedOperationKind;
  readonly label: string;
}

/**
 * Build the merged candidate (kept ∪ selected-dirty, my changes overlaid),
 * compile it through the one real document path, refuse on diagnostics the
 * change introduced, then issue the proposal bound to the consulted snapshot.
 */
function finish(
  ctx: GuidedContext,
  env: Env,
  changes: GuidedChange[],
  previews: Map<string, readonly { readonly start: number; readonly end: number }[]>,
  sourceTexts: Map<string, string>,
): GuidedOutcome {
  const changedKeys = changes.map((change) => change.key);
  // The selection carries the change's dependency closure: an in-flight view or
  // vocabulary document the new source names comes along, never the kept copy.
  const mergedBindingsDoc = changes.find((change) => change.key === "bindings");
  const mergedBindings =
    mergedBindingsDoc !== undefined
      ? readBindings(
          typeof mergedBindingsDoc.content === "string" ? mergedBindingsDoc.content : undefined,
        )
      : env.bindings;
  const dependencies: Record<string, string[]> = Object.create(null);
  for (const change of changes) {
    if (!change.key.startsWith("logic:") || typeof change.content !== "string") continue;
    dependencies[change.key] = inspectProjectSourceDependencies({
      source: change.content,
      profile: env.profile,
      bindings: mergedBindings,
    }).dependencies;
  }
  const selection = ctx.draft.select(changedKeys, dependencies);
  const merged: Record<string, string | Uint8Array> = { ...selection.documents() };
  for (const change of changes) {
    if (change.content === null) delete merged[change.key];
    else merged[change.key] = change.content;
  }
  let compiled: ReturnType<typeof compileProjectDocuments>;
  try {
    compiled = compileProjectDocuments({
      files: ctx.files,
      profileId: ctx.profileId,
      documents: merged,
    });
  } catch (error) {
    if (error instanceof ProjectDocumentCompileError)
      return refuse(env.kind, env.label, "uncompilable", error.message, error.key);
    return refuse(
      env.kind,
      env.label,
      "uncompilable",
      error instanceof Error ? error.message : String(error),
    );
  }
  // The merged image must not leave references the change introduced dangling:
  // inspect the compiled container and refuse errors inside the touched docs.
  const container = openContainer(compiled.files(), { profile: env.profile });
  const analysis = inspectProjectReferences({
    container,
    profile: env.profile,
    bindings: mergedBindings,
  });
  const errors = analysis.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error" && changedKeys.includes(diagnostic.document),
  );
  if (errors.length > 0)
    return refuse(env.kind, env.label, "missing", errors[0]!.message, errors[0]!.document);
  const detached: GuidedChange[] = changes.map((change) => ({
    key: change.key,
    content:
      typeof change.content === "string" || change.content === null
        ? change.content
        : new Uint8Array(change.content),
  }));
  const showCode: GuidedSourcePreview[] = [];
  for (const [key, spans] of previews) {
    const text = sourceTexts.get(key);
    if (text === undefined) continue;
    const seen = new Set<string>();
    const ranges = lineRanges(text, spans).filter(
      (range) =>
        !seen.has(`${range.start}:${range.end}`) && !!seen.add(`${range.start}:${range.end}`),
    );
    showCode.push({
      key,
      lines: ranges,
      text: ranges.map((range) => linesText(text, range)).join("\n"),
    });
  }
  const proposal = ctx.draft.propose(env.snapshot, env.label, detached);
  const draft = ctx.draft;
  return {
    ok: true,
    kind: env.kind,
    label: env.label,
    snapshot: env.snapshot,
    proposal,
    changes: detached,
    affectedKeys: changedKeys,
    showCode,
    apply() {
      return draft.apply(proposal);
    },
  };
}

/** Resolve a resource reference: a number, or a binding name of the right kind. */
function resourceRef(
  env: Env,
  value: number | string,
  kind: BindingKind,
): { num: number; text: string } | GuidedRefusal {
  if (typeof value === "string") {
    const binding = env.bindings[value];
    if (!binding || binding.kind !== kind)
      return refuse(
        env.kind,
        env.label,
        "missing",
        `'${value}' needs a ${kind} binding.`,
        "bindings",
      );
    return { num: binding.num, text: value };
  }
  if (!intIn(value, 0, 255))
    return refuse(env.kind, env.label, "invalid-input", `A ${kind} id must be an integer 0..255.`);
  return { num: value, text: String(value) };
}

interface RoomSource {
  readonly ok: true;
  readonly key: string;
  readonly source: string;
  readonly room: ParsedRoom;
}

/** Room source from the consulted documents; refusal-carrying helper. */
function roomSourceOf(env: Env, num: number): RoomSource | GuidedRefusal {
  const key = `logic:${num}`;
  const doc = env.documents[key];
  if (doc === undefined)
    return refuse(env.kind, env.label, "missing", `There is no room LOGIC ${num}.`, key);
  // An untouched LOGIC of an imported game takes part as the text that its editor shows.
  const source =
    typeof doc === "string"
      ? doc
      : projectLogicReader(env.documents, env.profile).exact(key, env.bindings)?.expansion.authored;
  if (source === undefined)
    return refuse(
      env.kind,
      env.label,
      "custom-code",
      `Studio cannot read all of LOGIC ${num}, so it cannot add lines there. Choose another room.`,
      key,
    );
  try {
    return { ok: true, key, source, room: parseRoomSource(source, env.bindings) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return refuse(
      env.kind,
      env.label,
      "uncompilable",
      `LOGIC ${num} does not parse as written: ${detail}`,
      key,
      error instanceof AssemblerError ? { start: error.line, end: error.line } : undefined,
    );
  }
}

function roomTitle(env: Env, num: number, srcFound?: RoomSource): string {
  const planned = env.world.rooms[String(num)]?.title;
  if (planned && planned.trim()) return planned.trim();
  const src = srcFound?.key === `logic:${num}` ? srcFound : roomSourceOf(env, num);
  if (src.ok) {
    const inits = initBlocks(src.room.program);
    const picNum = (inits[0] ? roomPicture(src.room, inits[0]) : null) ?? num;
    const picDoc = env.documents[`picture:${picNum}`];
    if (typeof picDoc === "string") {
      const match = /^#\s*([^:\n—]+)(?::|—)/.exec(picDoc);
      if (match?.[1]?.trim()) return match[1].trim();
    }
    const logicMatch = /^\/\/\s*([^:\n—]+)(?::|—)/.exec(src.source);
    if (logicMatch?.[1]?.trim()) return logicMatch[1].trim();
  } else {
    const picDoc = env.documents[`picture:${num}`];
    if (typeof picDoc === "string") {
      const match = /^#\s*([^:\n—]+)(?::|—)/.exec(picDoc);
      if (match?.[1]?.trim()) return match[1].trim();
    }
  }
  return `Room ${num}`;
}

// ---------- 1. Add room ----------

export interface GuidedAddRoomInput {
  /** Explicit resource ids; defaults allocate the lowest free id 1..255. */
  readonly logicId?: number;
  readonly pictureId?: number;
  /** Use an existing picture as the room's art. */
  readonly existingPicture?: number;
  /** Optional named bindings for the new room logic and picture. */
  readonly roomName?: string;
  readonly pictureName?: string;
  readonly title?: string;
  readonly description?: string;
  /** An existing view to place as the hero (number or view binding name). */
  readonly egoView?: number | string;
  readonly spawn?: { readonly x: number; readonly y: number; readonly horizon?: number };
}

export function prepareGuidedAddRoom(ctx: GuidedContext, input: GuidedAddRoomInput): GuidedOutcome {
  const kind: GuidedOperationKind = "add-room";
  const title = (input.title ?? "").trim();
  const label = title ? `Add room "${title}"` : "Add room";
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  const logic = allocateResourceId(env, "logic", input.logicId, label, kind);
  if (!("id" in logic)) return logic;
  const picture =
    input.existingPicture === undefined
      ? allocateResourceId(env, "picture", input.pictureId, label, kind)
      : intIn(input.existingPicture, 0, 255) &&
          env.documents[`picture:${input.existingPicture}`] !== undefined
        ? { id: input.existingPicture }
        : refuse(kind, label, "missing", "Choose an existing PICTURE for the room.");
  if (!("id" in picture)) return picture;
  const logicId = logic.id;
  const pictureId = picture.id;

  const bindings: Bindings = { ...env.bindings };
  for (const [name, bindingKind, num] of [
    [input.roomName, "logic", logicId],
    [input.pictureName, "picture", pictureId],
  ] as const) {
    if (name === undefined) continue;
    if (!BINDING_NAME.test(name))
      return refuse(
        kind,
        label,
        "invalid-input",
        `Binding name '${name}' must be a lowercase identifier of at most 64 characters.`,
      );
    const existing = bindings[name];
    if (existing && (existing.kind !== bindingKind || existing.num !== num))
      return refuse(
        kind,
        label,
        "occupied",
        `'${name}' already names ${existing.kind} ${existing.num}, not ${bindingKind} ${num}.`,
        "bindings",
      );
    bindings[name] = { kind: bindingKind, num };
  }

  let egoView: number | null = null;
  let egoRef = "";
  if (input.egoView !== undefined) {
    const ref = resourceRef(env, input.egoView, "view");
    if (!("num" in ref)) return ref;
    egoView = ref.num;
    egoRef = ref.text;
    if (env.documents[`view:${egoView}`] === undefined)
      return refuse(kind, label, "missing", `VIEW ${egoView} does not exist.`, `view:${egoView}`);
  }

  const spawn = input.spawn ?? { x: 80, y: 140 };
  if (!intIn(spawn.x, 0, 159) || !intIn(spawn.y, 0, 167) || !intIn(spawn.horizon ?? 36, 0, 166))
    return refuse(
      kind,
      label,
      "invalid-input",
      "spawn.x must be 0..159, spawn.y 0..167, spawn.horizon 0..166.",
    );
  const horizon = spawn.horizon ?? 36;

  if (egoView !== null) {
    const view = viewOf(env, egoView);
    const foot = view && footprint(view);
    if (!view || !foot)
      return refuse(
        kind,
        label,
        "missing",
        `VIEW ${egoView} has no drawable cel.`,
        `view:${egoView}`,
      );
    if (spawn.x + foot.width > 160 || spawn.y < foot.height - 1 || spawn.y <= horizon)
      return refuse(
        kind,
        label,
        "invalid-input",
        `The hero is ${foot.width} × ${foot.height} pixels and does not fit at (${spawn.x}, ${spawn.y}) below the horizon (Y ${horizon}).`,
      );
  }

  const roomTitle = title || `Room ${logicId}`;
  if (roomTitle.length > 160)
    return refuse(kind, label, "invalid-input", "title must be at most 160 characters.");
  const description = input.description ?? "";
  if (description.length > 4000)
    return refuse(kind, label, "invalid-input", "description must be at most 4000 characters.");

  // load.pic/draw.pic read the picture number from a variable. Allocate a
  // genuinely free slot — kept native operands, variable bindings and every
  // dirty logic source all count — under a readable name so no gameplay
  // variable is silently overwritten.
  const picVarName = freeBindingName(bindings, "pic_num");
  const picVar = allocateState(env, label, kind, "variable", bindings);
  if (!("num" in picVar)) return picVar;
  bindings[picVarName] = { kind: "variable", num: picVar.num };

  const picRef = input.pictureName !== undefined ? input.pictureName : String(pictureId);
  const lines: string[] = [
    `// ${roomTitle} — an empty room. The ${systemOperand("flag", 5, bindings)} block runs once on room entry: draw`,
    `// the picture${egoView !== null ? ", place ego, then hand control to the player" : ""}.`,
    `if (isset(${systemOperand("flag", 5, bindings)})) {`,
    `  assignn(${picVarName}, ${picRef});`,
    `  load.pic(${picVarName});`,
    `  draw.pic(${picVarName});`,
    `  show.pic();`,
  ];
  if (egoView !== null) {
    lines.push(
      `  set.horizon(${horizon});`,
      `  animate.obj(o0);`,
      `  load.view(${egoRef});`,
      `  set.view(o0, ${egoRef});`,
    );
    const view = viewOf(env, egoView)!;
    if (view.loops.length > 2) lines.push(`  set.loop(o0, 2);`);
    lines.push(`  position(o0, ${spawn.x}, ${spawn.y});`, `  draw(o0);`, `  player.control();`);
  }
  lines.push(`  accept.input();`, `}`, ``);
  const roomSource = lines.join("\n");
  const picSource = `# ${roomTitle} — an empty picture. Draw on it or replace it.\nend\n`;

  const world: World = JSON.parse(JSON.stringify(env.world)) as World;
  const planned = world.rooms[String(logicId)];
  world.rooms[String(logicId)] = {
    title: roomTitle,
    ...(title ? {} : { titleIsDefault: true as const }),
    description,
    exits: planned?.exits ?? {},
  };

  const changes: GuidedChange[] = [
    { key: `logic:${logicId}`, content: roomSource },
    ...(input.existingPicture === undefined
      ? [{ key: `picture:${pictureId}`, content: picSource }]
      : []),
    { key: "world", content: worldDocument(world) },
  ];
  if (bindingsDocument(bindings) !== bindingsDocument(env.bindings))
    changes.push({ key: "bindings", content: bindingsDocument(bindings) });

  return finish(
    ctx,
    env,
    changes,
    new Map([
      [`logic:${logicId}`, [{ start: 0, end: roomSource.length }]],
      ...(input.existingPicture === undefined
        ? [[`picture:${pictureId}`, [{ start: 0, end: picSource.length }]] as const]
        : []),
    ]),
    new Map([
      [`logic:${logicId}`, roomSource],
      ...(input.existingPicture === undefined
        ? [[`picture:${pictureId}`, picSource] as const]
        : []),
    ]),
  );
}

// ---------- 1b. Boilerplate part ----------

export interface GuidedBoilerplateInput {
  readonly part: BoilerplatePart;
}

/**
 * Add a ready shared-code part: one named LOGIC holding the menus and
 * Save/Restore, the game over box or a score screen, readable and editable.
 * The part's bindings belong to the game.
 */
export function prepareGuidedBoilerplate(
  ctx: GuidedContext,
  input: GuidedBoilerplateInput,
): GuidedOutcome {
  const kind: GuidedOperationKind = "add-boilerplate";
  const partLabel = BOILERPLATE_PART_LABEL[input.part];
  if (partLabel === undefined)
    return refuse(
      kind,
      "Add shared code",
      "invalid-input",
      "Choose one of the ready parts: Menus and Save/Restore, game over or score screen.",
    );
  const label = `Add ${partLabel}`;
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  const logic = allocateResourceId(env, "logic", undefined, label, kind);
  if (!("id" in logic)) return logic;
  const bindings: Bindings = { ...env.bindings };
  const logicName = freeBindingName(bindings, BOILERPLATE_PART_STEMS[input.part][0]!);
  bindings[logicName] = { kind: "logic", num: logic.id };

  const state = (stateKind: "flag" | "variable", stem: string) => {
    const name = freeBindingName(bindings, stem);
    const allocated = allocateState(env, label, kind, stateKind, bindings);
    if (!("num" in allocated)) return allocated;
    bindings[name] = { kind: stateKind, num: allocated.num };
    return { name };
  };

  const changes: GuidedChange[] = [];
  if (input.part !== "score") {
    const entries = [...env.words];
    const dictionary = new Map(env.dictionary);
    const commands = new Set([0, SAID_ANY_WORD, SAID_REST]);
    for (const { word } of TEMPLATE_COMMAND_WORDS) {
      if (input.part === "game-over" && word === "save") continue;
      const result = commandWordIds([word], entries, dictionary);
      if (result === "exhausted")
        return refuse(kind, label, "occupied", "No free word groups remain.", "words");
      const id = dictionary.get(word);
      if (id === undefined || commands.has(id))
        return refuse(
          kind,
          label,
          "occupied",
          `Give “${word}” its own word group in Vocabulary before adding this part.`,
          "words",
        );
      commands.add(id);
    }
    if (entries.length !== env.words.length)
      changes.push({ key: "words", content: wordsDocument(entries) });
  }

  let source: string;
  if (input.part === "menus") {
    const ready = state("flag", "menus_ready");
    if (!("name" in ready)) return ready;
    source = menusSource({ menusLogic: logicName, menusReady: ready.name }, bindings);
  } else if (input.part === "game-over") {
    const dead = state("flag", "dead");
    if (!("name" in dead)) return dead;
    const done = state("flag", "death_done");
    if (!("name" in done)) return done;
    const sound = allocateResourceId(env, "sound", undefined, label, kind);
    if (!("id" in sound)) return sound;
    const soundName = freeBindingName(bindings, "game_over_sound");
    bindings[soundName] = { kind: "sound", num: sound.id };
    changes.push({ key: `sound:${sound.id}`, content: JSON.stringify(BASE_TEMPLATE_DEATH_TRACKS) });
    source = gameOverSource(
      {
        gameOverLogic: logicName,
        dead: dead.name,
        sound: soundName,
        done: done.name,
      },
      bindings,
      inventoryLimit(env.savedContainer, env.profile),
    );
  } else {
    source = scoreSource(logicName, bindings);
  }

  const key = `logic:${logic.id}`;
  changes.push({ key, content: source }, { key: "bindings", content: bindingsDocument(bindings) });
  return finish(
    ctx,
    env,
    changes,
    new Map([[key, [{ start: 0, end: source.length }]]]),
    new Map([[key, source]]),
  );
}

// ---------- 2. Place hero ----------

export interface GuidedPlaceEgoInput {
  /** The room LOGIC number whose entry block places ego. */
  readonly room: number;
  /** A new existing view (number or view binding name); omit to keep it. */
  readonly view?: number | string;
  readonly x?: number;
  readonly y?: number;
}

export function prepareGuidedPlaceEgo(
  ctx: GuidedContext,
  input: GuidedPlaceEgoInput,
): GuidedOutcome {
  const kind: GuidedOperationKind = "place-ego";
  const label = "Place hero";
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  if (!intIn(input.room, 1, 255))
    return refuse(kind, label, "invalid-input", "room must be a LOGIC id 1..255.");
  if (input.view === undefined && input.x === undefined && input.y === undefined)
    return refuse(kind, label, "invalid-input", "Nothing to change: give a view or a position.");

  const found = roomSourceOf(env, input.room);
  if (!found.ok) return found;
  const edits = egoEdits(env, found, input);
  if (!Array.isArray(edits)) return edits;
  const result = spliceText(found.source, edits);
  return finish(
    ctx,
    env,
    [{ key: found.key, content: result.text }],
    new Map([[found.key, result.spans]]),
    new Map([[found.key, result.text]]),
  );
}

/** A VIEW keeps cycling its cels until LOGIC stops it. */
const EGO_LEGS = [
  "// Move the hero's legs only while the hero walks.",
  "if (equaln(ego_direction, 0)) {",
  "  stop.cycling(o0);",
  "  set.cel(o0, 0);",
  "} else {",
  "  start.cycling(o0);",
  "}",
];

/** The source edits that put the hero in one room, or move and redress the hero it has. */
function egoEdits(
  env: Env,
  found: RoomSource,
  input: Omit<GuidedPlaceEgoInput, "room">,
): TextEdit[] | GuidedRefusal {
  const { kind, label } = env;
  const { key, source, room } = found;
  const recognized = recognizeEgoSetup(room);
  if (!recognized.ok)
    return refuse(
      kind,
      label,
      "custom-code",
      `Studio cannot safely change the hero in this room because ${recognized.problem}. Edit the room's LOGIC by hand.`,
      key,
    );
  const setup = recognized.setup;
  const install = actorFreeEntry(room.program, env.profile);
  if (install && (input.view === undefined || input.x === undefined || input.y === undefined))
    return refuse(kind, label, "custom-code", "Choose a VIEW and a position for the hero.", key);

  const edits: TextEdit[] = [];
  let viewNum: number | null = numRef(setup.setView?.args[1]);
  const oldView = viewNum;

  if (input.view !== undefined) {
    const ref = resourceRef(env, input.view, "view");
    if (!("num" in ref)) return ref;
    if (env.documents[`view:${ref.num}`] === undefined)
      return refuse(kind, label, "missing", `VIEW ${ref.num} does not exist.`, `view:${ref.num}`);
    if (!install && (!setup.setView || oldView === null))
      return refuse(
        kind,
        label,
        "custom-code",
        "Studio cannot tell which VIEW the hero uses. Edit the room's LOGIC by hand.",
        key,
      );
    const loads = setup.loadViews.filter(
      (stmt) => stmt.args.length === 1 && numRef(stmt.args[0]) === oldView,
    );
    if (!install && loads.length === 0)
      return refuse(
        kind,
        label,
        "custom-code",
        `The room does not load VIEW ${oldView} in a way Studio can change. Edit the room's LOGIC by hand.`,
        key,
      );
    const view = viewOf(env, ref.num);
    if (
      !view ||
      !footprint(view) ||
      (install &&
        !view.loops.some((loop) =>
          loop.cels.some((cel) => cel.pixels.some((pixel) => pixel !== cel.transparentColor)),
        ))
    )
      return refuse(
        kind,
        label,
        "missing",
        `VIEW ${ref.num} has no drawable cel.`,
        `view:${ref.num}`,
      );
    for (const loop of setup.setLoops) {
      const loopNum = numRef(loop.args[1]);
      if (loopNum !== null && loopNum >= view.loops.length)
        return refuse(
          kind,
          label,
          "invalid-input",
          `VIEW ${ref.num} has ${view.loops.length} loop(s); the room asks for loop ${loopNum}.`,
          `view:${ref.num}`,
        );
    }
    if (!install) {
      const setViewSpan = callArgSpan(room, setup.setView!, 1);
      if (!setViewSpan)
        return refuse(
          kind,
          label,
          "custom-code",
          "Studio cannot safely change that line. Edit the room's LOGIC by hand.",
          key,
        );
      edits.push({ ...setViewSpan, text: ref.text });
      for (const load of loads) {
        const span = callArgSpan(room, load, 0);
        if (!span)
          return refuse(
            kind,
            label,
            "custom-code",
            "Studio cannot safely change that line. Edit the room's LOGIC by hand.",
            key,
          );
        edits.push({ ...span, text: ref.text });
      }
    }
    viewNum = ref.num;
  }

  let px: number | null = null;
  let py: number | null = null;
  if (input.x !== undefined || input.y !== undefined) {
    if (!install && !setup.position)
      return refuse(
        kind,
        label,
        "custom-code",
        "The room does not place the hero with plain numbers. Edit the room's LOGIC by hand.",
        key,
      );
    const oldX = numRef(setup.position?.args[1]);
    const oldY = numRef(setup.position?.args[2]);
    if (!install && (oldX === null || oldY === null))
      return refuse(
        kind,
        label,
        "custom-code",
        "The room does not place the hero with plain numbers. Edit the room's LOGIC by hand.",
        key,
      );
    px = input.x ?? oldX;
    py = input.y ?? oldY;
    if (!intIn(px, 0, 159) || !intIn(py, 0, 167))
      return refuse(kind, label, "invalid-input", "Choose X from 0 to 159 and Y from 0 to 167.");
    if (!install) {
      const xSpan = callArgSpan(room, setup.position!, 1);
      const ySpan = callArgSpan(room, setup.position!, 2);
      if (!xSpan || !ySpan)
        return refuse(
          kind,
          label,
          "custom-code",
          "Studio cannot safely change that line. Edit the room's LOGIC by hand.",
          key,
        );
      edits.push({ ...xSpan, text: String(px) }, { ...ySpan, text: String(py) });
    }
  } else if (setup.position) {
    px = numRef(setup.position.args[1]);
    py = numRef(setup.position.args[2]);
  }

  if (viewNum !== null && px !== null && py !== null) {
    const view = viewOf(env, viewNum);
    const foot = view && footprint(view);
    if (foot) {
      if (px + foot.width > 160 || py < foot.height - 1)
        return refuse(
          kind,
          label,
          "invalid-input",
          `The hero is ${foot.width} × ${foot.height} pixels and does not fit at (${px}, ${py}).`,
        );
      if (setup.horizon !== "dynamic" && py <= setup.horizon)
        return refuse(
          kind,
          label,
          "invalid-input",
          `The hero must stand lower than the horizon (Y ${setup.horizon}).`,
        );
      const pic = roomPicture(room, setup.init);
      if (pic !== null) {
        if (onBarrier(env, pic, px, py, foot.width))
          return refuse(
            kind,
            label,
            "invalid-input",
            `The hero cannot stand on the picture's walk barrier at (${px}, ${py}).`,
          );
      }
    }
  }

  if (install) {
    const lines = [
      "animate.obj(o0);",
      `load.view(${viewNum});`,
      `set.view(o0, ${viewNum});`,
      `position(o0, ${px}, ${py});`,
      "draw(o0);",
      "player.control();",
    ];
    // Install before an entry message can suspend the running game.
    const wait = setup.init.then.find(
      (stmt) =>
        stmt.type === "action" &&
        ["print", "print.v", "print.at", "print.at.v", "get.num", "get.string", "pause"].includes(
          stmt.name,
        ),
    );
    let insertion: TextEdit | "shared-line";
    if (wait) {
      const start = wait.tok.start - room.base;
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      const indent = source.slice(lineStart, start);
      insertion =
        indent.trim() === "" ? insertLinesEdit(source, lineStart, indent, lines) : "shared-line";
    } else insertion = insertAtThenEnd(room, setup.init, lines);
    const legs = insertBeforeFinalReturn(room, EGO_LEGS);
    if (insertion === "shared-line" || legs === "shared-line")
      return refuse(
        kind,
        label,
        "custom-code",
        "Studio cannot safely change this room's starting lines. Edit the room's LOGIC by hand.",
        key,
      );
    edits.push(insertion, legs);
  }
  return edits;
}

// ---------- 3. Respond to command ----------

export interface GuidedRespondInput {
  readonly room: number;
  /** The phrase to answer, e.g. "wave" or "look at the sign". */
  readonly command: string;
  /** The message to print, plain text. */
  readonly response: string;
  /**
   * Rewrite an existing identical handler's reply instead of refusing.
   * Only applies when the existing handler is a plain `said() → print`.
   */
  readonly replaceExisting?: boolean;
}

/**
 * The word-id sequence a `said(...)` condition compiles to, by the
 * assembler's own operand rule: the "*" and "..." spellings always emit the
 * any-word and rest-of-line ids — even when the game's dictionary claims
 * them — so the ordinary word lookup runs only when no reserved spelling is
 * present, and still has to meet the assembler's u16 operand range. Where it
 * declines, the remaining spellings and sigil operands resolve directly:
 * "anyword"/"rol" yield the reserved ids only when the dictionary does not
 * claim them, and a v/f/o/m/s operand emits its index. Null when a quoted
 * word is not in the dictionary: that said cannot assemble, so it can
 * consume nothing.
 */
function saidSeqIds(
  cond: TestExpr & { type: "cond" },
  dictionary: ReadonlyMap<string, number>,
): number[] | null {
  const reserved = cond.args.some(
    (arg) =>
      arg.kind === "str" && (arg.text.toLowerCase() === "*" || arg.text.toLowerCase() === "..."),
  );
  const direct = reserved ? null : saidWordIds(cond, dictionary);
  if (direct !== null)
    return direct.every((id) => Number.isInteger(id) && id >= 0 && id <= 65535) ? direct : null;
  const ids: number[] = [];
  for (const arg of cond.args) {
    let id: number;
    if (arg.kind === "str") {
      const word = arg.text.toLowerCase();
      const found = dictionary.get(word);
      if (word === "*" || (word === "anyword" && found === undefined)) id = SAID_ANY_WORD;
      else if (word === "..." || (word === "rol" && found === undefined)) id = SAID_REST;
      else if (found === undefined) return null;
      else id = found;
    } else {
      id = arg.kind === "num" ? arg.value : arg.index;
    }
    if (!Number.isInteger(id) || id < 0 || id > 65535) return null;
    ids.push(id);
  }
  return ids;
}

/**
 * Whether a said() word sequence answers a command with the given retained
 * words — the same scan the interpreter's word-sequence condition runs:
 * operand 1 matches any one retained word, and where the selected profile
 * recognizes the rest-of-line terminator a 9999 ends the pattern
 * successfully mid-input. Otherwise every retained word must be consumed
 * exactly, so a literal prefix like said("look") does not answer
 * "look north" while said(100, 1) and said(100, 9999) do.
 */
function saidSeqConsumes(
  seq: readonly number[],
  input: readonly number[],
  tailTerminator: boolean,
): boolean {
  let wi = 0;
  for (const p of seq) {
    if (p === SAID_REST && tailTerminator) return true;
    if (wi >= input.length) return false;
    if (p !== SAID_ANY_WORD && p !== input[wi]) return false;
    wi++;
  }
  return wi === input.length;
}

/** The `if`s of a list whose test mentions said(), with their resolved word sequences. */
function commandHandlers(
  stmts: readonly Stmt[],
  dictionary: ReadonlyMap<string, number>,
): { stmt: IfStmt; seqs: number[][] }[] {
  const handlers: { stmt: IfStmt; seqs: number[][] }[] = [];
  for (const stmt of stmts) {
    if (stmt.type !== "if") continue;
    const seqs = testConds(stmt.test)
      .filter((cond) => cond.name === "said")
      .map((cond) => saidSeqIds(cond, dictionary))
      .filter((seq): seq is number[] => seq !== null);
    if (seqs.length > 0) handlers.push({ stmt, seqs });
  }
  return handlers;
}

export function prepareGuidedRespondToCommand(
  ctx: GuidedContext,
  input: GuidedRespondInput,
): GuidedOutcome {
  const kind: GuidedOperationKind = "respond-to-command";
  const label = `Respond to "${(input.command ?? "").trim() || "?"}"`;
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  if (!intIn(input.room, 1, 255))
    return refuse(kind, label, "invalid-input", "room must be a LOGIC id 1..255.");
  const tokens = typeof input.command === "string" ? normalizeCommand(input.command) : null;
  if (!tokens)
    return refuse(
      kind,
      label,
      "invalid-input",
      "Use 1 to 10 words with lowercase letters and digits for the sentence.",
    );
  const response = input.response;
  if (!sayable(response)) return refuse(kind, label, "invalid-input", UNSAYABLE);

  const found = roomSourceOf(env, input.room);
  if (!found.ok) return found;
  const { key, source, room } = found;

  const entries: WordEntry[] = env.words.map((entry) => ({ ...entry }));
  const dictionary = new Map(env.dictionary);
  const resolved = commandWordIds(tokens, entries, dictionary);
  if (resolved === "ignored")
    return refuse(
      kind,
      label,
      "invalid-input",
      "Every word in that command is an ignored filler word.",
    );
  if (resolved === "exhausted")
    return refuse(kind, label, "occupied", "The dictionary has no free word ids left.");
  const { retained, added } = resolved;
  const newSeq = retained.map((text) => dictionary.get(text)!);

  const handlers = commandHandlers(room.program, dictionary);
  const identical = handlers.filter((handler) =>
    handler.seqs.some(
      (seq) => seq.length === newSeq.length && seq.every((v, i) => v === newSeq[i]),
    ),
  );
  const shadowing = handlers.filter((handler) =>
    handler.seqs.some((seq) =>
      saidSeqConsumes(seq, newSeq, env.profile.wordSequenceTailTerminator),
    ),
  );

  // An answer inside another block can come first, when that block runs.
  const outer = new Set<Stmt>(room.program);
  const inner = commandHandlers(
    everyStatement(room.program).filter((stmt) => !outer.has(stmt)),
    dictionary,
  ).find(({ seqs }) =>
    seqs.some((seq) => saidSeqConsumes(seq, newSeq, env.profile.wordSequenceTailTerminator)),
  );
  const note = inner && {
    note: `Line ${lineOf(source, inner.stmt.tok.start - room.base)} can already answer “${retained.join(" ")}”.`,
  };

  const changes: GuidedChange[] = [];
  const previews = new Map<string, { start: number; end: number }[]>();
  const texts = new Map<string, string>();

  if (identical.length > 0) {
    const handler = identical[0]!;
    if (!input.replaceExisting)
      return refuse(
        kind,
        label,
        "conflict",
        `The room already answers '${retained.join(" ")}'. Choose another sentence or replace its answer.`,
        key,
        {
          start: lineOf(source, handler.stmt.tok.start - room.base),
          end: lineOf(source, handler.stmt.end - room.base),
        },
      );
    // Replace only the plain `if (said(…)) { print(…); }` shape.
    const only = handler.stmt.then[0];
    if (
      handler.stmt.else_ !== null ||
      handler.stmt.test.type !== "cond" ||
      handler.stmt.then.length !== 1 ||
      !only ||
      only.type !== "action" ||
      only.name !== "print" ||
      only.args.length !== 1
    )
      return refuse(
        kind,
        label,
        "custom-code",
        "This sentence uses custom LOGIC. Edit its answer in the code.",
        key,
        {
          start: lineOf(source, handler.stmt.tok.start - room.base),
          end: lineOf(source, handler.stmt.end - room.base),
        },
      );
    const print = only;
    const arg = print.args[0]!;
    const quoted = quoteLogicString(response);
    // A message that another line shows as well keeps its text.
    const shared =
      arg.kind === "m" &&
      everyStatement(room.program).filter(
        (stmt) =>
          stmt.type === "action" &&
          stmt.args.some((other) => other.kind === "m" && other.index === arg.index),
      ).length > 1;
    let edit: TextEdit;
    if (arg.kind === "str" || shared) {
      const span = callArgSpan(room, print, 0);
      if (!span)
        return refuse(kind, label, "custom-code", "The reply text is not a plain string.", key);
      edit = { ...span, text: quoted };
    } else {
      const num = arg.kind === "m" ? arg.index : numRef(arg);
      if (num === null)
        return refuse(kind, label, "custom-code", "The reply is not a plain message.", key);
      const directive = messageDirectives(room).find((d) => d.num === num);
      if (!directive)
        return refuse(
          kind,
          label,
          "custom-code",
          `Message ${num} has no #message directive to rewrite; edit it by hand.`,
          key,
        );
      edit =
        directive.stringStart !== undefined
          ? { start: directive.stringStart, end: directive.end, text: quoted }
          : { start: directive.start, end: directive.end, text: `#message ${num} ${quoted}` };
    }
    const result = spliceText(source, [edit]);
    changes.push({ key, content: result.text });
    previews.set(key, [{ start: edit.start, end: edit.start + edit.text.length }]);
    texts.set(key, result.text);
    if (added.length > 0) changes.push({ key: "words", content: wordsDocument(entries) });
    return { ...finish(ctx, env, changes, previews, texts), ...note };
  }

  if (shadowing.length > 0) {
    const handler = shadowing[0]!;
    return refuse(
      kind,
      label,
      "conflict",
      `An earlier rule answers '${retained.join(" ")}' first. Choose different words or edit the LOGIC.`,
      key,
      {
        start: lineOf(source, handler.stmt.tok.start - room.base),
        end: lineOf(source, handler.stmt.end - room.base),
      },
    );
  }

  const said = `said(${retained.map((word) => quoteLogicString(word)).join(", ")})`;
  const handlerLines = [`if (${said}) {`, `  print(${quoteLogicString(response)});`, `}`];
  const inserted = insertBeforeFinalReturn(room, handlerLines);
  if (inserted === "shared-line" || inserted === null)
    return refuse(
      kind,
      label,
      "custom-code",
      "The room's closing `return;` does not stand on its own line; edit the source first.",
      key,
    );
  const result = spliceText(source, [inserted]);
  changes.push({ key, content: result.text });
  previews.set(key, [{ start: inserted.start, end: inserted.start + inserted.text.length }]);
  texts.set(key, result.text);
  if (added.length > 0) changes.push({ key: "words", content: wordsDocument(entries) });
  return { ...finish(ctx, env, changes, previews, texts), ...note };
}

// ---------- 4. Connect door ----------

export interface GuidedConnectDoorInput {
  readonly room: number;
  readonly destination: number;
  /** The doorway region in the source room: ego baseline inside → walk through. */
  readonly box: RuleBox;
  readonly label?: string;
  /** Rule id; defaults to `door-<destination>` (suffixed if taken). */
  readonly id?: string;
  /** A mirrored doorway in the destination, leading back. */
  readonly returnDoor?: {
    readonly box: RuleBox;
    readonly label?: string;
    readonly id?: string;
    /** Where ego stands back in this room after returning; defaults to the room's own spawn. */
    readonly arrival?: { readonly x: number; readonly y: number };
  };
  /**
   * Where ego stands in the destination after walking through. A destination without a hero gets
   * one there, wearing `view`.
   */
  readonly arrival?: { readonly x: number; readonly y: number; readonly view?: number };
}

function doorRuleLines(id: string, labelText: string, box: RuleBox, destination: number): string[] {
  return [
    `// @rule ${id} ${JSON.stringify(labelText)} exit`,
    `if (posn(o0, ${box.x1}, ${box.y1}, ${box.x2}, ${box.y2})) {`,
    `  new.room(${destination});`,
    `}`,
    `// @end`,
  ];
}

export function prepareGuidedConnectDoor(
  ctx: GuidedContext,
  input: GuidedConnectDoorInput,
): GuidedOutcome {
  const kind: GuidedOperationKind = "connect-door";
  const label = `Connect room ${input.room} to room ${input.destination}`;
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  if (!intIn(input.room, 1, 255) || !intIn(input.destination, 1, 255))
    return refuse(kind, label, "invalid-input", "room and destination must be LOGIC ids 1..255.");
  if (!input.box || !boxValid(input.box))
    return refuse(
      kind,
      label,
      "invalid-input",
      "The doorway box needs x1<=x2 within 0..159 and y1<=y2 within 0..167.",
    );

  const srcFound = roomSourceOf(env, input.room);
  if (!srcFound.ok) return srcFound;
  const src = srcFound;
  if (env.documents[`logic:${input.destination}`] === undefined)
    return refuse(
      kind,
      label,
      "missing",
      `There is no room LOGIC ${input.destination}; add the room first.`,
      `logic:${input.destination}`,
    );
  const box = doorFor(env, src.room, input.box);
  if (!box)
    return refuse(
      kind,
      label,
      "invalid-input",
      "The hero cannot walk into this box. Draw it where the hero can walk.",
      src.key,
    );

  const srcScan = scanRules(src.source);
  if (srcScan.blocker)
    return refuse(
      kind,
      label,
      "custom-code",
      `The room's rule annotations are broken (${srcScan.blocker}); edit the source first.`,
      src.key,
    );

  for (const stmt of src.room.program) {
    const door = doorExitOf(stmt);
    if (
      door &&
      door.destination === input.destination &&
      door.box.x1 === box.x1 &&
      door.box.y1 === box.y1 &&
      door.box.x2 === box.x2 &&
      door.box.y2 === box.y2
    )
      return refuse(
        kind,
        label,
        "conflict",
        `That doorway to room ${input.destination} already exists.`,
        src.key,
        {
          start: lineOf(src.source, stmt.tok.start - src.room.base),
          end: lineOf(src.source, stmt.end - src.room.base),
        },
      );
  }

  const srcSetup = recognizeEgoSetup(src.room);
  const srcStart = srcSetup.ok ? spotOf(srcSetup.setup.position) : null;

  const srcId = input.id ?? freeRuleId(srcScan.rules, `door-${input.destination}`);
  if (srcId === null || !RULE_ID.test(srcId))
    return refuse(
      kind,
      label,
      "occupied",
      "No free rule id is available for this doorway (or the given id is invalid).",
      src.key,
    );
  if (srcScan.rules.some((rule) => rule.id === srcId))
    return refuse(kind, label, "occupied", `Rule id '${srcId}' is already used.`, src.key);
  const srcLabel =
    (input.label ?? `To room ${input.destination}`).trim() || `To room ${input.destination}`;
  if (srcLabel.length > 80 || /[\n"]/.test(srcLabel))
    return refuse(
      kind,
      label,
      "invalid-input",
      "Door labels must be one line of up to 80 characters.",
    );

  const changes: GuidedChange[] = [];
  const previews = new Map<string, SplicedText["spans"]>();
  const texts = new Map<string, string>();
  const srcEdits: TextEdit[] = [];

  const ruleLines = doorRuleLines(srcId, srcLabel, box, input.destination);
  const inserted = insertBeforeFinalReturn(src.room, ruleLines);
  if (inserted === "shared-line" || inserted === null)
    return refuse(
      kind,
      label,
      "custom-code",
      "The room's closing `return;` does not stand on its own line; edit the source first.",
      src.key,
    );
  srcEdits.push(inserted);
  // The hero whom the room's start or another door puts in the new one comes in beside it.
  const placed = srcSetup.ok ? everyStatement(srcSetup.setup.init.then) : [];
  for (const stmt of actionsNamed(placed, "position").filter(({ args }) => isEgo(args[0]))) {
    const spot = spotOf(stmt);
    const beside = spot && besideDoors(env, src.room, spot, box);
    const first = callArgSpan(src.room, stmt, 1);
    const last = callArgSpan(src.room, stmt, 2);
    if (beside && beside !== spot && first && last)
      srcEdits.push({ start: first.start, end: last.end, text: `${beside.x}, ${beside.y}` });
  }

  const world: World = JSON.parse(JSON.stringify(env.world)) as World;
  const ensureRoomMeta = (num: number) => {
    let entry = world.rooms[String(num)];
    if (!entry) {
      entry = { title: roomTitle(env, num, src), description: "", exits: {} };
      world.rooms[String(num)] = entry;
    } else if (entry.title === `Room ${num}`) {
      const better = roomTitle(env, num, src);
      if (better !== `Room ${num}`) entry.title = better;
    }
    return entry;
  };
  ensureRoomMeta(input.room).exits[srcId] = input.destination;

  // An explicit point, or the destination's own start.
  if (
    input.arrival !== undefined &&
    (!intIn(input.arrival.x, 0, 159) || !intIn(input.arrival.y, 0, 167))
  )
    return refuse(kind, label, "invalid-input", "arrival x must be 0..159 and y 0..167.");
  const dest = roomSourceOf(env, input.destination);
  const destSetup: EgoRecognition = dest.ok
    ? recognizeEgoSetup(dest.room)
    : { ok: false, problem: "" };
  const destStart = destSetup.ok ? spotOf(destSetup.setup.position) : null;
  const asked = input.arrival ?? destStart;
  const arrival =
    dest.ok && asked ? besideDoors(env, dest.room, asked, undefined, input.arrival?.view) : asked;
  const writes = input.returnDoor !== undefined || input.arrival !== undefined;
  if (writes || arrival !== asked) {
    if (!dest.ok) return dest;
    const destScan = scanRules(dest.source);
    if (writes && destScan.blocker)
      return refuse(
        kind,
        label,
        "custom-code",
        `The destination's rule annotations are broken (${destScan.blocker}); edit the source first.`,
        dest.key,
      );

    const edits: TextEdit[] = [];
    if (input.returnDoor !== undefined) {
      const ret = input.returnDoor;
      if (!boxValid(ret.box))
        return refuse(
          kind,
          label,
          "invalid-input",
          "The return doorway box needs x1<=x2 within 0..159 and y1<=y2 within 0..167.",
        );
      for (const stmt of dest.room.program) {
        const door = doorExitOf(stmt);
        if (
          door &&
          door.destination === input.room &&
          door.box.x1 === ret.box.x1 &&
          door.box.y1 === ret.box.y1 &&
          door.box.x2 === ret.box.x2 &&
          door.box.y2 === ret.box.y2
        )
          return refuse(
            kind,
            label,
            "conflict",
            `That doorway back to room ${input.room} already exists.`,
            dest.key,
            {
              start: lineOf(dest.source, stmt.tok.start - dest.room.base),
              end: lineOf(dest.source, stmt.end - dest.room.base),
            },
          );
      }
      const retId = ret.id ?? freeRuleId(destScan.rules, `door-${input.room}`);
      if (retId === null || !RULE_ID.test(retId))
        return refuse(
          kind,
          label,
          "occupied",
          "No free rule id is available for the return doorway.",
          dest.key,
        );
      if (destScan.rules.some((rule) => rule.id === retId))
        return refuse(kind, label, "occupied", `Rule id '${retId}' is already used.`, dest.key);
      const retLabel = (ret.label ?? `To room ${input.room}`).trim() || `To room ${input.room}`;
      if (retLabel.length > 80 || /[\n"]/.test(retLabel))
        return refuse(
          kind,
          label,
          "invalid-input",
          "Door labels must be one line of up to 80 characters.",
        );

      const retLines = doorRuleLines(retId, retLabel, ret.box, input.room);
      const retInsert = insertBeforeFinalReturn(dest.room, retLines);
      if (retInsert === "shared-line" || retInsert === null)
        return refuse(
          kind,
          label,
          "custom-code",
          "The destination's closing `return;` does not stand on its own line; edit the source first.",
          dest.key,
        );
      edits.push(retInsert);
      ensureRoomMeta(input.destination).exits[retId] = input.room;
    }

    // The arrival must not stand inside the return doorway. The override also
    // stops ego's carried direction, so walking momentum cannot drift ego
    // back into a doorway after landing.
    const newEgo =
      input.arrival?.view !== undefined &&
      destSetup.ok &&
      actorFreeEntry(dest.room.program, env.profile);
    if (newEgo) {
      const placed = egoEdits(env, dest, { ...input.arrival!, ...arrival });
      if (!Array.isArray(placed)) return placed;
      edits.push(...placed);
    }
    const mustLand =
      input.returnDoor !== undefined ||
      arrival !== asked ||
      (!newEgo && (arrival?.x !== destStart?.x || arrival?.y !== destStart?.y));
    if (input.returnDoor !== undefined) {
      if (arrival === null)
        return refuse(
          kind,
          label,
          "invalid-input",
          "Give an arrival point, or let the destination recognize its own entry position first.",
          dest.key,
        );
      if (insideBox(arrival.x, arrival.y, input.returnDoor.box))
        return refuse(
          kind,
          label,
          "invalid-input",
          `Arrival (${arrival.x},${arrival.y}) stands inside the return doorway; ego would loop straight back.`,
          dest.key,
        );
    }
    if (mustLand && arrival !== null) {
      if (!destSetup.ok)
        return refuse(
          kind,
          label,
          "custom-code",
          `Studio cannot safely change the destination room's starting lines because ${destSetup.problem}. Place the arrival point in the room's LOGIC by hand.`,
          dest.key,
        );
      // Only arrivals *from this source room* land at the override point.
      const guard = insertAtThenEnd(dest.room, destSetup.setup.init, [
        `if (equaln(${systemOperand("variable", 1, env.bindings)}, ${input.room})) {`,
        `  position(o0, ${arrival.x}, ${arrival.y});`,
        `  assignn(${systemOperand("variable", 6, env.bindings)}, 0);`,
        `}`,
      ]);
      if (guard !== "shared-line") edits.push(guard);
      else if (writes)
        return refuse(
          kind,
          label,
          "custom-code",
          "Studio cannot safely change the destination room's starting lines. Place the arrival point in the room's LOGIC by hand.",
          dest.key,
        );
    } else if (input.arrival !== undefined && !destSetup.ok) {
      return refuse(
        kind,
        label,
        "custom-code",
        `Studio cannot safely change the destination room's starting lines because ${destSetup.problem}. Place the arrival point in the room's LOGIC by hand.`,
        dest.key,
      );
    }

    // The reciprocal landing: ego stepping back through the mirror doorway
    // arrives in *this* room — outside its doorway, standing still.
    if (input.returnDoor !== undefined) {
      const ret = input.returnDoor;
      const landing = ret.arrival ?? srcStart;
      if (landing !== null && (!intIn(landing.x, 0, 159) || !intIn(landing.y, 0, 167)))
        return refuse(
          kind,
          label,
          "invalid-input",
          "The return landing needs x 0..159 and y 0..167.",
          src.key,
        );
      if (landing === null)
        return refuse(
          kind,
          label,
          "invalid-input",
          `Give returnDoor.arrival, or let room ${input.room} recognize its own entry position first.`,
          src.key,
        );
      for (const stmt of src.room.program) {
        const door = doorExitOf(stmt);
        if (door && insideBox(landing.x, landing.y, door.box))
          return refuse(
            kind,
            label,
            "conflict",
            `Return landing (${landing.x},${landing.y}) stands inside a doorway to room ${door.destination}; ego would loop straight through.`,
            src.key,
            {
              start: lineOf(src.source, stmt.tok.start - src.room.base),
              end: lineOf(src.source, stmt.end - src.room.base),
            },
          );
      }
      if (!srcSetup.ok)
        return refuse(
          kind,
          label,
          "custom-code",
          `Studio cannot safely change this room's starting lines because ${srcSetup.problem}. Place the return landing in the room's LOGIC by hand.`,
          src.key,
        );
      const landingGuard = insertAtThenEnd(src.room, srcSetup.setup.init, [
        `if (equaln(${systemOperand("variable", 1, env.bindings)}, ${input.destination})) {`,
        `  position(o0, ${landing.x}, ${landing.y});`,
        `  assignn(${systemOperand("variable", 6, env.bindings)}, 0);`,
        `}`,
      ]);
      if (landingGuard === "shared-line")
        return refuse(
          kind,
          label,
          "custom-code",
          "Studio cannot safely change this room's starting lines. Place the return landing in the room's LOGIC by hand.",
          src.key,
        );
      srcEdits.push(landingGuard);
    }

    if (edits.length > 0) {
      const destResult = spliceText(dest.source, edits);
      changes.push({ key: dest.key, content: destResult.text });
      previews.set(dest.key, destResult.spans);
      texts.set(dest.key, destResult.text);
    }
  }

  const srcResult = spliceText(src.source, srcEdits);
  changes.push({ key: src.key, content: srcResult.text });
  // The door comes first: its lines are the ones the editor shows.
  previews.set(src.key, [...srcResult.spans].reverse());
  texts.set(src.key, srcResult.text);

  changes.push({ key: "world", content: worldDocument(world) });
  const prepared = finish(ctx, env, changes, previews, texts);
  return prepared.ok && arrival ? { ...prepared, arrival } : prepared;
}

// ---------- 5. Play sound on event ----------

export type GuidedCueTarget =
  | { readonly type: "command"; readonly command: string }
  | { readonly type: "region"; readonly rule: string };

export interface GuidedPlaySoundInput {
  readonly room: number;
  /** An existing SOUND resource (number or sound binding name). */
  readonly sound: number | string;
  readonly on: GuidedCueTarget;
  /** Teach a new command and create its handler when it has no earlier answer. */
  readonly createCommand?: boolean;
  /** Optional message printed when the sound completes. */
  readonly completionMessage?: string;
  /** Completion flag binding name; defaults to a free `cue_done` variant. */
  readonly flag?: string;
  /** Region retrigger-guard binding name; defaults to a free `cue_started` variant. */
  readonly startFlag?: string;
}

function freeBindingName(bindings: Bindings, stem: string): string {
  if (!bindings[stem]) return stem;
  for (let n = 2; n < 100; n++) if (!bindings[`${stem}_${n}`]) return `${stem}_${n}`;
  return stem;
}

export function prepareGuidedPlaySound(
  ctx: GuidedContext,
  input: GuidedPlaySoundInput,
): GuidedOutcome {
  const kind: GuidedOperationKind = "play-sound";
  const label = "Play a sound";
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  if (!intIn(input.room, 1, 255))
    return refuse(kind, label, "invalid-input", "room must be a LOGIC id 1..255.");
  const found = roomSourceOf(env, input.room);
  if (!found.ok) return found;
  const { key, source, room } = found;

  const ref = resourceRef(env, input.sound, "sound");
  if (!("num" in ref)) return ref;
  if (env.documents[`sound:${ref.num}`] === undefined)
    return refuse(kind, label, "missing", `SOUND ${ref.num} does not exist.`, `sound:${ref.num}`);

  const message = input.completionMessage;
  if (
    message !== undefined &&
    (typeof message !== "string" ||
      message.trim().length === 0 ||
      message.length > 512 ||
      [...message].some((ch) => ch.codePointAt(0)! > 0xff))
  )
    return refuse(
      kind,
      label,
      "invalid-input",
      "completionMessage must be 1 to 512 displayable characters.",
    );

  const bindings: Bindings = { ...env.bindings };
  const needFlag = (name: string | undefined, stem: string) => {
    const chosen = name ?? freeBindingName(bindings, stem);
    if (!BINDING_NAME.test(chosen))
      return refuse(
        kind,
        label,
        "invalid-input",
        `Flag name '${chosen}' must be a lowercase identifier of at most 64 characters.`,
      );
    const existing = bindings[chosen];
    if (existing && existing.kind !== "flag")
      return refuse(
        kind,
        label,
        "occupied",
        `'${chosen}' already names ${existing.kind} ${existing.num}, not a flag.`,
        "bindings",
      );
    if (existing) return { num: existing.num, name: chosen };
    const allocated = allocateState(env, label, kind, "flag", bindings);
    if (!("num" in allocated)) return allocated;
    bindings[chosen] = {
      kind: "flag",
      num: allocated.num,
    };
    return { num: allocated.num, name: chosen };
  };

  const done = needFlag(input.flag, "cue_done");
  if (!("num" in done)) return done;
  if (done.num < 32)
    return refuse(
      kind,
      label,
      "invalid-input",
      `f${done.num} is interpreter-owned (flags 0..31); pick a completion flag at 32 or above.`,
      "bindings",
    );

  const edits: TextEdit[] = [];

  const entries = env.words.map((entry) => ({ ...entry }));
  const dictionary = new Map(env.dictionary);
  let newCommand: string[] = [];

  if (input.on.type === "command") {
    const tokens = typeof input.on.command === "string" ? normalizeCommand(input.on.command) : null;
    if (!tokens)
      return refuse(kind, label, "invalid-input", "The cue command must be 1 to 10 simple words.");
    if (input.createCommand) {
      const resolved = commandWordIds(tokens, entries, dictionary);
      if (resolved === "ignored")
        return refuse(kind, label, "invalid-input", "Type a sentence with a word the game keeps.");
      if (resolved === "exhausted")
        return refuse(kind, label, "occupied", "The dictionary has no free word ids left.");
    }
    const seq: number[] = [];
    const retainedWords: string[] = [];
    for (let index = 0; index < tokens.length;) {
      const match = matchDictionaryPhrase(tokens, index, dictionary);
      index += match.length;
      if (match.id === undefined)
        return refuse(
          kind,
          label,
          "missing",
          `The room's dictionary does not know '${match.text}'.`,
          "words",
        );
      if (match.id !== 0) {
        seq.push(match.id);
        retainedWords.push(match.text);
      }
    }
    if (seq.length === 0)
      return refuse(kind, label, "invalid-input", "The cue command is only filler words.");
    const handlers = commandHandlers(room.program, dictionary);
    const matches = handlers.filter((handler) =>
      handler.seqs.some((s) => s.length === seq.length && s.every((v, i) => v === seq[i])),
    );
    if (matches.length === 0 && !input.createCommand)
      return refuse(
        kind,
        label,
        "missing",
        `This room needs an answer for '${tokens.join(" ")}'.`,
        key,
      );
    if (matches.length > 1)
      return refuse(
        kind,
        label,
        "custom-code",
        `More than one rule answers '${tokens.join(" ")}'; pick one by hand.`,
        key,
      );
    if (matches.length === 0) {
      if (
        handlers.some((handler) =>
          handler.seqs.some((pattern) =>
            saidSeqConsumes(pattern, seq, env.profile.wordSequenceTailTerminator),
          ),
        )
      )
        return refuse(
          kind,
          label,
          "conflict",
          "An earlier answer uses that sentence. Choose another sentence or edit its LOGIC.",
          key,
        );
      newCommand = [
        `if (said(${retainedWords.map(quoteLogicString).join(", ")})) {`,
        `  load.sound(${ref.text});`,
        `  sound(${ref.text}, ${done.name});`,
        `}`,
      ];
    } else {
      const handler = matches[0]!.stmt;
      if (actionsNamed(handler.then, "sound").length > 0)
        return refuse(
          kind,
          label,
          "conflict",
          `The answer for '${tokens.join(" ")}' already plays a sound. Choose another sentence.`,
          key,
          {
            start: lineOf(source, handler.tok.start - room.base),
            end: lineOf(source, handler.end - room.base),
          },
        );
      // The cue starts before any modal print window in the handler opens.
      const trigger = insertAtThenStart(room, handler, [
        `load.sound(${ref.text});`,
        `sound(${ref.text}, ${done.name});`,
      ]);
      if (trigger === "shared-line")
        return refuse(
          kind,
          label,
          "custom-code",
          "This answer uses custom LOGIC. Add the sound in the code.",
          key,
        );
      edits.push(trigger);
    }
  } else {
    const wanted = input.on.rule;
    const scan = scanRules(source);
    if (scan.blocker)
      return refuse(
        kind,
        label,
        "custom-code",
        `The room's rule annotations are broken (${scan.blocker}); edit the source first.`,
        key,
      );
    const rule = scan.rules.find((r) => r.id === wanted);
    if (!rule)
      return refuse(kind, label, "missing", `There is no annotated rule '${wanted}'.`, key);
    if (!rule.terminated)
      return refuse(kind, label, "custom-code", `Rule '${wanted}' has no @end.`, key, {
        start: rule.openLine,
        end: rule.closeLine,
      });
    if (rule.kind !== "region")
      return refuse(
        kind,
        label,
        "invalid-input",
        `Rule '${wanted}' is an exit, not a region.`,
        key,
        { start: rule.openLine, end: rule.closeLine },
      );
    const stmt = statementInRule(room, rule);
    const flag = stmt === null ? null : regionFlagOf(stmt);
    if (flag === null)
      return refuse(
        kind,
        label,
        "custom-code",
        `Rule '${wanted}' is not a recognized region; bind the cue by hand.`,
        key,
        { start: rule.openLine, end: rule.closeLine },
      );
    const started = needFlag(input.startFlag, "cue_started");
    if (!("num" in started)) return started;
    if (started.num < 32)
      return refuse(
        kind,
        label,
        "invalid-input",
        `f${started.num} is interpreter-owned (flags 0..31); pick a started guard at 32 or above.`,
        "bindings",
      );
    const ruleRange = { start: rule.openLine, end: rule.closeLine };
    // Numeric identities decide: sound() clears its completion flag when the
    // cue starts, and reset() clears it on completion. If that flag is also
    // the started guard or the region's latch, clearing re-arms them and the
    // cue restarts forever — or, guarding with the latch itself, never fires.
    if (done.num === started.num)
      return refuse(
        kind,
        label,
        "conflict",
        `Completion flag and started guard are both f${done.num}; clearing the completion flag on start would re-arm the guard and restart the cue every cycle.`,
        key,
        ruleRange,
      );
    if (done.num === flag)
      return refuse(
        kind,
        label,
        "conflict",
        `The completion flag is the region's own latch (f${flag}); clearing it would re-arm the once-only region.`,
        key,
        ruleRange,
      );
    if (started.num === flag)
      return refuse(
        kind,
        label,
        "conflict",
        `The started guard is the region's own latch (f${flag}); guarded by its own setter the cue could never fire.`,
        key,
        ruleRange,
      );
    const flagText_ = flagText(env, flag);
    edits.push(
      insertLinesEdit(source, lineStartOffset(source, rule.closeLine + 1), "", [
        `if (isset(${flagText_}) && !isset(${started.name})) {`,
        `  set(${started.name});`,
        `  load.sound(${ref.text});`,
        `  sound(${ref.text}, ${done.name});`,
        `}`,
      ]),
    );
  }

  const completion = [
    ...newCommand,
    `if (isset(${done.name})) {`,
    ...(message !== undefined ? [`  print(${quoteLogicString(message)});`] : []),
    `  reset(${done.name});`,
    `}`,
  ];
  const completionEdit = insertBeforeFinalReturn(room, completion);
  if (completionEdit === "shared-line" || completionEdit === null)
    return refuse(
      kind,
      label,
      "custom-code",
      "The room's closing `return;` does not stand on its own line; edit the source first.",
      key,
    );
  edits.push(completionEdit);

  const result = spliceText(source, edits);
  const changes: GuidedChange[] = [{ key, content: result.text }];
  if (entries.length !== env.words.length)
    changes.push({ key: "words", content: wordsDocument(entries) });
  if (bindingsDocument(bindings) !== bindingsDocument(env.bindings))
    changes.push({ key: "bindings", content: bindingsDocument(bindings) });
  const previews = new Map([
    [key, edits.map((e) => ({ start: e.start, end: e.start + e.text.length }))],
  ]);
  const texts = new Map([[key, result.text]]);
  return finish(ctx, env, changes, previews, texts);
}

// ---------- 6. A thing to pick up ----------

export interface GuidedItemInput {
  /** The room it lies in. */
  readonly room: number;
  /** What the player calls it: its name in OBJECTS and the words after "get". */
  readonly name: string;
  readonly view: number;
  /** The VIEW was made for this thing, and takes its name. */
  readonly newView?: boolean;
  readonly x: number;
  readonly y: number;
  /** What the game says when the player takes it. */
  readonly response: string;
}

/** Every statement of a LOGIC, at any depth. */
function everyStatement(stmts: readonly Stmt[]): Stmt[] {
  return stmts.flatMap((stmt) =>
    stmt.type === "if"
      ? [stmt, ...everyStatement(stmt.then), ...everyStatement(stmt.else_ ?? [])]
      : [stmt],
  );
}

/** The actions of a LOGIC, each with its first number, from its source or from its bytes. */
function numberedActions(env: Env, num: number): { name?: string; first: number }[] {
  const document = env.documents[`logic:${num}`];
  if (document === undefined) return [];
  try {
    if (typeof document !== "string")
      return decodeLogicInsns(document, { profile: env.profile }).map(({ name, args }) => ({
        ...(name ? { name } : {}),
        first: args?.[0] ?? 0,
      }));
    return everyStatement(parseRoomSource(document, env.bindings).program).flatMap((stmt) => {
      if (stmt.type !== "action") return [];
      const ref = stmt.args[0];
      return [{ name: stmt.name, first: ref?.kind === "o" ? ref.index : (numRef(ref) ?? 0) }];
    });
  } catch {
    return []; // An unfinished LOGIC cannot run yet.
  }
}

/** A screen object that nothing animates in this room, in LOGIC 0 or in a LOGIC they call. */
function freeScreenObject(env: Env, room: number): number {
  const running = new Set([0, room]);
  const taken = new Set<number>();
  for (const logic of running)
    for (const { name, first } of numberedActions(env, logic)) {
      if (name === "animate.obj") taken.add(first);
      else if (name === "call") running.add(first);
    }
  let free = 1;
  while (taken.has(free)) free++;
  return free;
}

/** Whether a LOGIC names an object, by its slot, its plain number or its own name. */
export function namesItem(source: string, bindings: Bindings, item: number): boolean {
  const words = new Set(source.match(/\w+/g));
  return (
    words.has(`i${item}`) ||
    new RegExp(`\\b(get|drop|put|has|obj\\.in\\.room)\\(\\s*${item}\\b`).test(source) ||
    Object.entries(bindings).some(
      ([name, binding]) => binding.kind === "inventory" && binding.num === item && words.has(name),
    )
  );
}

/**
 * An object that lies in a room until the player takes it: its row in OBJECTS, the lines that
 * draw it and the answer to "get" and its name, as the LOGIC cookbook writes them.
 */
export function prepareGuidedItem(ctx: GuidedContext, input: GuidedItemInput): GuidedOutcome {
  const kind: GuidedOperationKind = "add-item";
  const label = "Thing to pick up";
  const consulted = consult(ctx, kind, label);
  if ("code" in consulted) return consulted;
  const env: Env = { ...consulted, kind, label };

  const found = roomSourceOf(env, input.room);
  if (!found.ok) return found;
  const { key, source, room } = found;
  if (
    initBlocks(room.program).some(({ then }) =>
      everyStatement(then).some((stmt) => stmt.type === "return"),
    )
  )
    return refuse(
      kind,
      label,
      "custom-code",
      "This room's LOGIC stops early when the hero enters. Add the thing in the LOGIC.",
      key,
    );
  const tokens = normalizeCommand(input.name);
  if (!tokens || tokens.length > 4)
    return refuse(
      kind,
      label,
      "invalid-input",
      "Name the thing with one to four plain words, such as key.",
    );
  const name = tokens.join(" ");
  if (!sayable(input.response)) return refuse(kind, label, "invalid-input", UNSAYABLE);

  const objects = env.documents["inventory"];
  // A game opened from its AGI files keeps OBJECT as bytes until somebody edits it.
  const items: { name: string; startingRoom: number }[] =
    typeof objects === "string" ? JSON.parse(objects) : readInventoryObjects(objects, env.profile);
  const same = items.findIndex((item) => normalizeCommand(item.name)?.join(" ") === name);
  // An object that lies here already, and that the room never names, is the one meant.
  const lying = items[same]?.startingRoom === input.room && !namesItem(source, env.bindings, same);
  if (same >= 0 && !lying)
    return refuse(
      kind,
      label,
      "conflict",
      `OBJECTS already has a ${name}. Choose another name.`,
      "inventory",
    );
  if (!lying && items.length > 255)
    return refuse(kind, label, "occupied", "OBJECTS is full. Edit an existing object.");

  const entries: WordEntry[] = env.words.map((entry) => ({ ...entry }));
  const dictionary = new Map(env.dictionary);
  const verb = !dictionary.has("get") && dictionary.has("take") ? "take" : "get";
  const resolved = commandWordIds([verb, ...tokens], entries, dictionary);
  if (resolved === "exhausted")
    return refuse(kind, label, "occupied", "The dictionary has no free word ids left.");
  if (resolved === "ignored" || resolved.retained.length < 2)
    return refuse(kind, label, "invalid-input", "The game ignores that word. Choose another name.");
  for (const word of ["get", "take", "pick up"])
    if (!dictionary.has(word)) entries.push({ word, id: dictionary.get(verb)! });
  const { retained } = resolved;
  const sentence = retained.map((word) => dictionary.get(word)!);
  const earlier = commandHandlers(room.program, dictionary).find((handler) =>
    handler.seqs.some((seq) =>
      saidSeqConsumes(seq, sentence, env.profile.wordSequenceTailTerminator),
    ),
  );
  if (earlier)
    return refuse(
      kind,
      label,
      "conflict",
      `The room already answers '${retained.join(" ")}'. Choose another name or edit the LOGIC.`,
      key,
      {
        start: lineOf(source, earlier.stmt.tok.start - room.base),
        end: lineOf(source, earlier.stmt.end - room.base),
      },
    );

  const { view, x, y } = input;
  const cel = env.documents[`view:${view}`] === undefined ? null : viewOf(env, view);
  const foot = cel && footprint(cel);
  if (!foot)
    return refuse(kind, label, "missing", `VIEW ${view} has no drawable cel.`, `view:${view}`);
  if (!intIn(x, 0, 160 - foot.width) || !intIn(y, foot.height - 1, 167))
    return refuse(
      kind,
      label,
      "invalid-input",
      `The ${name} is ${foot.width} × ${foot.height} pixels and does not fit at (${x}, ${y}).`,
    );
  const entry = recognizeEgoSetup(room);
  const pic = entry.ok ? roomPicture(room, entry.setup.init) : null;
  if (pic !== null && onBarrier(env, pic, x, y, foot.width))
    return refuse(
      kind,
      label,
      "invalid-input",
      `The picture has a walk barrier at (${x}, ${y}). Drag the ${name} to another spot.`,
    );

  const object = `o${freeScreenObject(env, input.room)}`;
  const viewName = freeBindingName(env.bindings, `${tokens.join("_")}_view`);
  const drawing = input.newView ? viewName : view;
  const item = `i${lying ? same : items.length}`;
  const lies = `obj.in.room(${item}, current_room)`;
  const high = !entry.ok || entry.setup.horizon === "dynamic" || y <= entry.setup.horizon;
  const inserted = insertBeforeFinalReturn(room, [
    `// The ${name} lies here until the player takes it.`,
    `if (isset(new_room) && ${lies}) {`,
    `  load.view(${drawing});`,
    `  animate.obj(${object});`,
    `  set.view(${object}, ${drawing});`,
    `  position(${object}, ${x}, ${y});`,
    `  ignore.objs(${object});`,
    ...(high ? [`  ignore.horizon(${object});`] : []),
    `  draw(${object});`,
    `}`,
    `if (said(${retained.map((word) => quoteLogicString(word)).join(", ")})) {`,
    `  if (${lies}) {`,
    `    get(${item});`,
    `    erase(${object});`,
    `    print(${quoteLogicString(input.response)});`,
    `  } else {`,
    `    print(${quoteLogicString(`You see no ${name} here.`)});`,
    `  }`,
    `}`,
  ]);
  if (inserted === "shared-line")
    return refuse(
      kind,
      label,
      "custom-code",
      "The room's closing `return;` does not stand on its own line; edit the source first.",
      key,
    );
  const result = spliceText(source, [inserted]);
  const changes: GuidedChange[] = [{ key, content: result.text }];
  if (!lying)
    changes.push({
      key: "inventory",
      content: JSON.stringify([...items, { name, startingRoom: input.room }]),
    });
  if (input.newView)
    changes.push({
      key: "bindings",
      content: bindingsDocument({ ...env.bindings, [viewName]: { kind: "view", num: view } }),
    });
  if (entries.length > env.words.length)
    changes.push({ key: "words", content: wordsDocument(entries) });
  return finish(ctx, env, changes, new Map([[key, result.spans]]), new Map([[key, result.text]]));
}
