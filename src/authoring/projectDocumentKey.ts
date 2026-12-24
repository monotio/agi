/**
 * The project document key grammar shared by the workspace and recovery
 * codecs: a `logic:`/`picture:`/`view:`/`sound:` resource number in 0–255,
 * a named document or an attachment. Pure validation only — codecs import
 * this directly so they never load the draft workspace.
 */
import type { ResourceKind } from "../types.ts";

export type ProjectDocumentKey =
  | { readonly type: "resource"; readonly kind: ResourceKind; readonly num: number }
  | { readonly type: "words" }
  | { readonly type: "inventory" }
  | { readonly type: "bindings" }
  /** Belongs to the project and not to the playable game, so a play recording holds none. */
  | { readonly type: "metadata" };

/** Every named document. A new kind is added here, and every reader of a project follows. */
export const NAMED_DOCUMENTS: Readonly<
  Record<string, Exclude<ProjectDocumentKey["type"], "resource">>
> = {
  words: "words",
  inventory: "inventory",
  bindings: "bindings",
  world: "metadata",
  tests: "metadata",
  references: "metadata",
  music: "metadata",
  notes: "metadata",
  images: "metadata",
};
const RESOURCE_DOCUMENT = /^(logic|picture|view|sound):(0|[1-9]\d{0,2})$/;

export function readProjectDocumentKey(key: string): ProjectDocumentKey | undefined {
  const resource = RESOURCE_DOCUMENT.exec(key);
  if (resource) {
    const num = Number(resource[2]);
    return num > 255 ? undefined : { type: "resource", kind: resource[1] as ResourceKind, num };
  }
  if (/^attachment:[a-f0-9]{64}$/.test(key)) return { type: "metadata" };
  return Object.hasOwn(NAMED_DOCUMENTS, key) ? { type: NAMED_DOCUMENTS[key]! } : undefined;
}

export function checkProjectDocumentKey(key: string): ProjectDocumentKey {
  const document = readProjectDocumentKey(key);
  if (document === undefined) throw new Error(`Invalid project document: ${key}`);
  return document;
}
