/**
 * Native project reference inventory shared by editor and agent clients.
 * Literal operands are definite references, including uses in unreachable code;
 * variable operands remain unresolved unless a local picture assignment proves
 * their target. Source drafts, world plans and stored tests must
 * contribute their own references before a caller authorizes removal.
 */
import { resourceReferenceOperand } from "../logic/commandReference.ts";
export { resourceReferenceOperand } from "../logic/commandReference.ts";
import { inspectLogicResource, type DecodedInsn } from "../logic/disassembler.ts";
import { actionSpec, conditionSpec, SAID_ANY_WORD, SAID_REST } from "../logic/opcodes.ts";
import { parseWordsTok } from "../logic/words.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import { RESOURCE_KINDS, type GameContainer, type ResourceKind } from "../types.ts";
import { readInventoryObjects } from "./inventory.ts";

type TargetKind = ResourceKind | "item" | "word";
type Target =
  | { readonly kind: TargetKind; readonly num: number }
  | { readonly kind: TargetKind; readonly variable: number };
interface Reference {
  readonly document: string;
  /** Code-section byte offset; omitted for auxiliary documents. */
  readonly pc?: number;
  readonly operand?: number;
  readonly command: string;
  readonly target: Target;
}
interface Diagnostic {
  readonly document: string;
  readonly pc?: number;
  readonly operand?: number;
  readonly command?: string;
  readonly code:
    | "missing-resource"
    | "missing-item"
    | "missing-word"
    | "unresolved-reference"
    | "incomplete-logic"
    | "unreadable-document";
  readonly severity: "error" | "warning";
  readonly message: string;
}

/** Prove picture IDs within straight-line runs of assignments and picture reads. */
function localPictureTargets(instructions: readonly DecodedInsn[]): ReadonlyMap<number, number> {
  const targets = new Map<number, number>();
  const values = new Map<number, number>();
  const entries = new Set(
    instructions.filter(({ kind }) => kind === "if" || kind === "goto").map(({ target }) => target),
  );
  for (const instruction of instructions) {
    if (entries.has(instruction.at)) values.clear();
    switch (instruction.name) {
      case "assignn":
        values.set(instruction.args![0]!, instruction.args![1]!);
        break;
      case "load.pic":
      case "draw.pic":
      case "overlay.pic":
      case "discard.pic": {
        const value = values.get(instruction.args![0]!);
        if (value !== undefined) targets.set(instruction.at, value);
        break;
      }
      default:
        // Branches and action opcodes outside this sequence may invalidate the assignment.
        values.clear();
    }
  }
  return targets;
}

export function inspectProjectReferences(input: {
  readonly container: GameContainer;
  readonly profile: AgiProfile;
  readonly bindings?: Readonly<Record<string, { readonly kind: string; readonly num: number }>>;
  /** Agent-enabled missing-room creation is an explicit caller policy. */
  readonly allowMissingRooms?: boolean;
}): {
  readonly references: readonly Reference[];
  readonly diagnostics: readonly Diagnostic[];
  /** Definite document dependencies; unresolved resource targets add no invented IDs. */
  readonly dependencies: Readonly<Record<string, readonly string[]>>;
  /** Damaged inputs prevent a complete inventory of their uses. */
  readonly unknownDocuments: readonly string[];
  /** Native LOGIC bytes for the removal review's contextual target analysis. */
  readonly logics: ReadonlyMap<number, Uint8Array>;
} {
  const { container, profile } = input;
  const references: Reference[] = [];
  const diagnostics: Diagnostic[] = [];
  const unknown = new Set<string>();
  const logics = new Map<number, Uint8Array>();
  const dependencies: Record<string, Set<string>> = Object.create(null);
  const unreadable = (document: string, error: unknown): void => {
    unknown.add(document);
    diagnostics.push({
      document,
      code: "unreadable-document",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  };
  const add = (reference: Reference): void => {
    references.push(reference);
    const target = reference.target;
    const dependency =
      target.kind === "item"
        ? "inventory"
        : target.kind === "word"
          ? "words"
          : "num" in target
            ? `${target.kind}:${target.num}`
            : undefined;
    if (dependency !== undefined) (dependencies[reference.document] ??= new Set()).add(dependency);
  };
  const dictionary = new Map<string, number>();
  let wordIds: Set<number> | undefined;
  try {
    const payload = container.files.get("WORDS.TOK");
    for (const entry of payload ? parseWordsTok(payload) : []) dictionary.set(entry.word, entry.id);
    wordIds = new Set(dictionary.values());
  } catch (error) {
    unreadable("words", error);
  }
  let inventoryCount: number | undefined;
  try {
    inventoryCount = readInventoryObjects(container.files.get("OBJECT"), profile).length;
  } catch (error) {
    unreadable("inventory", error);
  }
  for (let num = 0; num < 256; num++) {
    const document = `logic:${num}`;
    try {
      const payload = container.getResource("logic", num);
      if (!payload) continue;
      logics.set(num, payload);
      const decoded = inspectLogicResource(payload, { profile, dictionary });
      for (const message of decoded.warnings) {
        unknown.add(document);
        diagnostics.push({ document, code: "incomplete-logic", severity: "error", message });
      }
      const pictureTargets = decoded.warnings.length
        ? undefined
        : localPictureTargets(decoded.instructions);
      const calls = [
        ...decoded.instructions
          .filter((instruction) => instruction.kind === "action")
          .map((instruction) => ({
            at: instruction.at,
            name: instruction.name!,
            args: instruction.args!,
            operands: actionSpec(instruction.name!, profile)!.operands,
          })),
        ...decoded.predicates.map((predicate) => ({
          ...predicate,
          operands: conditionSpec(predicate.name)!.operands,
        })),
      ].sort((left, right) => left.at - right.at);
      for (const call of calls) {
        const origin = { document, pc: call.at, command: call.name };
        const resource = resourceReferenceOperand(call.name, profile);
        if (resource) {
          const value = call.args[resource.operand]!;
          const picture = resource.kind === "picture" ? pictureTargets?.get(call.at) : undefined;
          add({
            ...origin,
            operand: resource.operand,
            target:
              resource.variable && picture === undefined
                ? { kind: resource.kind, variable: value }
                : { kind: resource.kind, num: picture ?? value },
          });
        }
        call.operands.forEach((operand, index) => {
          if (operand === "item")
            add({ ...origin, operand: index, target: { kind: "item", num: call.args[index]! } });
        });
        if (call.name === "said")
          for (const [index, id] of call.args.entries())
            if (id !== SAID_ANY_WORD && id !== SAID_REST)
              add({ ...origin, operand: index, target: { kind: "word", num: id } });
      }
    } catch (error) {
      unreadable(document, error);
    }
  }
  for (const [name, binding] of Object.entries(input.bindings ?? {}))
    if ((RESOURCE_KINDS as readonly string[]).includes(binding.kind))
      add({
        document: "bindings",
        command: name,
        target: { kind: binding.kind as ResourceKind, num: binding.num },
      });

  // One part can have hundreds of uses, and each read unpacks it again.
  const parts = new Map<string, { readonly missing: boolean; readonly error?: unknown }>();
  function readPart(kind: ResourceKind, num: number) {
    const key = `${kind}:${num}`;
    let part = parts.get(key);
    if (part === undefined) {
      try {
        part = { missing: container.getResource(kind, num) === null };
      } catch (error) {
        part = { missing: false, error };
      }
      parts.set(key, part);
    }
    return part;
  }
  for (const reference of references) {
    const { target, ...origin } = reference;
    if ("variable" in target) {
      diagnostics.push({
        ...origin,
        code: "unresolved-reference",
        severity: "warning",
        message: `${reference.command} reads its ${target.kind} target from v${target.variable}; the target is unresolved.`,
      });
      continue;
    }
    if (target.kind === "word") {
      if (wordIds !== undefined && !wordIds.has(target.num))
        diagnostics.push({
          ...origin,
          code: "missing-word",
          severity: "error",
          message: `WORDS has no group ${target.num}. Add a word to it, or change this number.`,
        });
    } else if (target.kind === "item") {
      if (inventoryCount !== undefined && target.num >= inventoryCount)
        diagnostics.push({
          ...origin,
          code: "missing-item",
          severity: "error",
          message: `There is no object ${target.num}. Add it, or change this number.`,
        });
    } else {
      const part = readPart(target.kind, target.num);
      if (part.error !== undefined) unreadable(`${target.kind}:${target.num}`, part.error);
      if (!part.missing || (input.allowMissingRooms && reference.command === "new.room")) continue;
      diagnostics.push({
        ...origin,
        code: "missing-resource",
        severity: reference.document === "bindings" ? "warning" : "error",
        message: `There is no ${target.kind.toUpperCase()} ${target.num}. Add it, or change this number.`,
      });
    }
  }
  return {
    references,
    diagnostics,
    dependencies: Object.fromEntries(
      Object.entries(dependencies).map(([key, values]) => [key, [...values].sort()]),
    ),
    unknownDocuments: [...unknown].sort(),
    logics,
  };
}
