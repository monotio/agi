import { isBindingName } from "../../../../src/authoring/authoringState.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectBindings.ts";
import type { ProjectContent } from "../../../../src/authoring/projectContent.ts";
import { systemBindingInfos } from "../../../../src/logic/systemNames.ts";

export const FIRST_STATE_NUMBER = { flag: 16, variable: 27 } as const;

export interface StateBindingInput {
  kind: keyof typeof FIRST_STATE_NUMBER;
  num: number | string;
  name: string;
}

export interface StateBindingError {
  field: "name" | "number";
  message: string;
}

const reservedNames = new Set(systemBindingInfos().map(({ name }) => name));

export function bindingNameError(name: string): string | undefined {
  if (!name) return "Give it a name first.";
  // Numbered LOGIC operands already have a meaning, such as f16 and v27.
  if (!isBindingName(name) || /^[vfomsiwc]\d+$/.test(name))
    return "Use a name like door_open, with lowercase letters, numbers, and underscores.";
  return undefined;
}

/** Validate the working document and the proposed binding before staging either. */
export function prepareStateBinding(
  source: ProjectContent | undefined,
  input: StateBindingInput,
): { content: string } | { error: StateBindingError } {
  const text = source ?? "{}";
  let bindings;
  let existing: Record<string, unknown>;
  try {
    if (typeof text !== "string") throw new Error("Bindings must be text.");
    bindings = readBindingsDocument(text);
    existing = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: { field: "name", message: "Fix the bindings document before adding a name." } };
  }
  const { kind, num } = input;
  const name = input.name.trim();
  const invalidName = bindingNameError(name);
  if (invalidName) return { error: { field: "name", message: invalidName } };
  if (Object.hasOwn(bindings, name) || reservedNames.has(name))
    return { error: { field: "name", message: "That name is taken." } };
  const first = FIRST_STATE_NUMBER[kind];
  if (typeof num !== "number" || !Number.isInteger(num) || num < first || num > 255)
    return { error: { field: "number", message: `Choose a ${kind} number from ${first} to 255.` } };
  if (Object.values(bindings).some((binding) => binding.kind === kind && binding.num === num))
    return { error: { field: "number", message: `That ${kind} number already has a name.` } };

  // Keep the original entries, including fields the bindings reader does not use.
  const content = JSON.stringify({ ...existing, [name]: { kind, num } });
  try {
    readBindingsDocument(content);
  } catch {
    return { error: { field: "name", message: "The bindings document has reached its limit." } };
  }
  return { content };
}
