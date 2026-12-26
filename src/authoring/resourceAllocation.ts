/**
 * Automatic binding-ID allocation against a project snapshot. Occupied numbers
 * come from three places: the container's indexed resources, the existing
 * binding records, and — for flags and variables — the operands every compiled
 * logic actually uses, plus formatted message/view/inventory text. Pure and provider-independent: it reads a structural
 * context and returns fresh numbers; nothing here mutates the container or
 * the bindings record, and a failed call reserves nothing.
 */
import { readableResources } from "../container/container.ts";
import { inspectLogicResource } from "../logic/disassembler.ts";
import { actionSpec, conditionSpec } from "../logic/opcodes.ts";
import { analyzeLogicSyntax, type Ref, type Stmt, type TestExpr } from "../logic/syntax.ts";
import { parseView } from "../view/view.ts";
import { readInventoryObjects } from "./inventory.ts";
import { expandProjectLogic } from "./projectLogic.ts";
import { inspectProjectReferences } from "./projectReferences.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import { RESOURCE_KINDS, type GameContainer, type ResourceKind } from "../types.ts";

/** The families automatic allocation can number. */
export type AllocationKind = ResourceKind | "flag" | "variable";

/**
 * The project slice allocation reads. Structural, not a session: any holder
 * of a container, its interpreter profile, its word dictionary and its
 * binding records can call.
 */
export interface AllocationContext {
  readonly container: GameContainer;
  readonly profile: AgiProfile;
  /** The same lowercase word -> id map logic disassembly renders said() against. */
  readonly dictionary: ReadonlyMap<string, number>;
  readonly bindings: Readonly<Record<string, { readonly kind: string; readonly num: number }>>;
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

/** Discover static operands; refuse where runtime indirection obscures usage, or tell `unproven`. */
export function occupiedIds(
  context: AllocationContext,
  kind: AllocationKind,
  warnings = new Set<string>(),
  unproven?: () => void,
): Set<number> {
  const used = new Set<number>();
  for (const binding of Object.values(context.bindings)) {
    if (binding.kind === kind) used.add(binding.num);
  }
  if (kind !== "flag" && kind !== "variable") {
    for (let num = 0; num < 256; num++) {
      try {
        if (context.container.getResource(kind, num)) used.add(num);
      } catch {
        // A damaged indexed resource stays occupied: its slot is not reusable.
        used.add(num);
      }
    }
    const analysis = inspectProjectReferences(context);
    for (const reference of analysis.references) {
      if (reference.target.kind !== kind) continue;
      if ("num" in reference.target) used.add(reference.target.num);
      else
        warnings.add(
          `${reference.document} has an unresolved ${kind} target from v${reference.target.variable}. Allocated IDs avoid known stored references.`,
        );
    }
    if (analysis.unknownDocuments.length)
      warnings.add(
        `References in ${analysis.unknownDocuments.join(", ")} could not be completely inspected. Allocated IDs avoid known stored references.`,
      );
    return used;
  }
  for (const [num, payload] of readableResources(context.container, "logic")) {
    const { profile, dictionary } = context;
    let decoded;
    try {
      decoded = inspectLogicResource(payload, { profile, dictionary });
    } catch (error) {
      // What a truncated LOGIC uses stays unknown.
      if (!unproven) throw error;
      unproven();
      continue;
    }
    const calls = [
      ...decoded.instructions
        .filter((instruction) => instruction.kind === "action")
        .map((instruction) => ({
          name: instruction.name!,
          args: instruction.args!,
          operands: actionSpec(instruction.name!, context.profile)!.operands,
        })),
      ...decoded.predicates.map((predicate) => ({
        ...predicate,
        operands: conditionSpec(predicate.name)!.operands,
      })),
    ];
    if (
      decoded.warnings.length > 0 ||
      calls.some(({ name }) => INDIRECT_VAR_OPS[name] || INDIRECT_FLAG_OPS[name])
    ) {
      if (!unproven)
        throw new Error(
          `Logic ${num} has indirect or undecodable state access. Read its logic and bind an explicit ID; automatic allocation cannot establish a free ${kind}.`,
        );
      unproven();
    }
    for (const call of calls) {
      call.operands.forEach((operand, index) => {
        if (operand === (kind === "flag" ? "flag" : "var")) used.add(call.args[index]!);
      });
    }
    if (kind === "variable")
      for (const message of decoded.messages)
        reserveFormattedVariables(message ?? "", used, warnings);
  }
  if (kind === "variable") {
    const reserve = (texts: () => readonly string[]) => {
      try {
        for (const text of texts()) reserveFormattedVariables(text, used, warnings);
      } catch (error) {
        // The texts of a damaged resource stay unknown.
        if (!unproven) throw error;
        unproven();
      }
    };
    const { container, profile } = context;
    for (const payload of readableResources(container, "view").values())
      reserve(() => [parseView(payload, profile).description ?? ""]);
    reserve(() =>
      readInventoryObjects(container.files.get("OBJECT"), profile).map(({ name }) => name),
    );
  }
  return used;
}

interface SourceStateUse {
  readonly vars: Set<number>;
  readonly flags: Set<number>;
  readonly indirectVar: boolean;
  readonly indirectFlag: boolean;
}

/**
 * Variable and flag slots that a LOGIC which builds uses, read through the language's own operand
 * semantics — never a spelling guess. The source is expanded exactly like `compileProjectLogic`
 * (external bindings become `#define` lines that a local `#define` shadows), so references are
 * resolved the way the assembler resolves them. Each operand position is then classified by the
 * profile's opcode table — `assignn(32, 7)` reserves variable 32 while the immediate `7`, a `posn`
 * coordinate, a `print(m32)` message slot, or a `v33` used as a resource operand stays untouched;
 * `%v`/`%o` reads inside message strings reserve their variable.
 */
export function sourceStateUse(
  source: string,
  bindings: Readonly<Record<string, { readonly num: number }>>,
  profile: AgiProfile,
): SourceStateUse {
  const vars = new Set<number>();
  const flags = new Set<number>();
  let indirectVar = false;
  let indirectFlag = false;
  const expansion = expandProjectLogic(source, bindings, true);
  const analysis = analyzeLogicSyntax(expansion.prelude + source);
  const visitArgs = (name: string, args: readonly Ref[]) => {
    const spec = actionSpec(name, profile) ?? conditionSpec(name);
    // said() args are word ids/strings — emitted bytes, never state reads.
    if (spec === undefined || spec.name === "said") return;
    if (INDIRECT_VAR_OPS[name]) indirectVar = true;
    if (INDIRECT_FLAG_OPS[name]) indirectFlag = true;
    for (const [index, arg] of args.entries()) {
      const operand = spec.operands[index];
      if ((operand !== "var" && operand !== "flag") || arg.kind === "str") continue;
      // refByte semantics: any non-string ref emits its index/value byte.
      (operand === "var" ? vars : flags).add(arg.kind === "num" ? arg.value : arg.index);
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
    if (token.type === "string") reserveFormattedVariables(token.text, vars, new Set());
  }
  return { vars, flags, indirectVar, indirectFlag };
}

/**
 * Every number in the text of a LOGIC that does not build, also behind its bound names. Nobody can
 * tell yet which of them are flags or variables, and a few too many is fine.
 */
export function numbersInText(
  source: string,
  bindings: Readonly<Record<string, { readonly num: number }>>,
): ReadonlySet<number> {
  const numbers = (source.match(/\d+/g) ?? []).map(Number);
  // `f33` and `v45` hold their number after a letter; a name such as `door_2` gives one too many.
  const bound = (source.match(/[a-z_]\w*/gi) ?? []).flatMap((name) => bindings[name]?.num ?? []);
  return new Set([...numbers, ...bound]);
}

/** Mirrors formatter token consumption; %o reads a variable holding an item ID. */
function reserveFormattedVariables(text: string, used: Set<number>, warnings: Set<string>): void {
  for (let at = 0; at < text.length;) {
    if (text[at++] !== "%") continue;
    const code = text[at++] ?? "";
    if (!"vsmgow".includes(code) || code === "") continue;
    let number = 0;
    while (at < text.length && text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57)
      number = number * 10 + text.charCodeAt(at++) - 48;
    if ((code === "v" || code === "o") && number <= 255) used.add(number);
    // Runtime strings/parsed words are recursively formatted. Their contents
    // can name variables that no stored operand or message reveals.
    if (code === "s" || code === "w")
      warnings.add(
        "Runtime formatted text can read additional variables. Allocated IDs avoid known stored references; runtime text reads remain unknown.",
      );
  }
}

/**
 * Reserve `count` fresh numbers for `kind`, ascending from the lowest free
 * slot: 1 for resources, 32 for flags and variables, whose lower slots are
 * interpreter state. Numbers already bound or used by compiled logic stay
 * occupied; a logic whose state access cannot be proven static — indirect
 * operands or bytecode the disassembler cannot reconstruct — refuses the
 * whole allocation rather than guess. Runtime text reads are reported as warnings,
 * since player input can mention any variable. The batch is atomic: either `count`
 * distinct numbers come back, or an error and nothing is reserved.
 */
export function allocateProjectIds(
  context: AllocationContext,
  kind: AllocationKind,
  count = 1,
): { readonly ids: readonly number[]; readonly warnings: readonly string[] } {
  if (
    kind !== "flag" &&
    kind !== "variable" &&
    !(RESOURCE_KINDS as readonly string[]).includes(kind)
  )
    throw new Error(`Invalid allocation kind '${String(kind)}'.`);
  if (!Number.isInteger(count) || count < 1 || count > 256)
    throw new RangeError("count must be an integer in 1..256.");
  const warnings = new Set<string>();
  const used = occupiedIds(context, kind, warnings);
  const start = kind === "flag" || kind === "variable" ? 32 : 1;
  const ids: number[] = [];
  for (let candidate = start; candidate < 256 && ids.length < count; candidate++) {
    if (used.has(candidate)) continue;
    used.add(candidate);
    ids.push(candidate);
  }
  if (ids.length < count) throw new Error(`No free ${kind} IDs remain.`);
  return { ids, warnings: [...warnings] };
}

/**
 * One flag or variable for the ready-made forms: the lowest free one. Where a game also reaches
 * them by a number in a variable, none is provably free, and a form takes the highest that nothing
 * names; one Undo gives it back. The Agent's tools keep the refusal of `allocateProjectIds`.
 */
export function freeStateId(
  context: AllocationContext,
  kind: "flag" | "variable",
  draft: { readonly named: ReadonlySet<number>; readonly byNumber: boolean },
): number | undefined {
  let proven = !draft.byNumber;
  const used = occupiedIds(context, kind, new Set(), () => {
    proven = false;
  });
  const free = Array.from({ length: 224 }, (_, index) => index + 32).filter(
    (id) => !used.has(id) && !draft.named.has(id),
  );
  return free.at(proven ? 0 : -1);
}
