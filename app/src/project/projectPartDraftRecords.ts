import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { DraftRecovery } from "../../../src/authoring/projectRecoveryCodec.ts";
import { checkProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";

/** A part's content hash, or `null` when the game had no such part. */
export type PartBase = string | null;

export interface PartDraft {
  readonly projectId: string;
  readonly format: "monotio.agi.part-draft";
  readonly version: 1;
  readonly key: string;
  readonly lifetime: string;
  readonly receipt: string;
  readonly parent: string | null;
  readonly content: ProjectContent | null;
  readonly editVersion?: number | undefined;
  readonly operation?: readonly string[] | undefined;
  readonly baseImage?: string | undefined;
  /**
   * The game's part this edit was last reconciled with, so the edit is judged against its own
   * part when the rest of the game changes. Absent on rows saved before the field existed.
   */
  readonly basePart?: PartBase | undefined;
  readonly renumber?: RenumberReceipt | undefined;
}

/** A missing or damaged value reads as unknown, so the edit and its project still open. */
function readPartBase(raw: unknown): PartBase | undefined {
  return raw === null || (typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw)) ? raw : undefined;
}
export interface DraftMove {
  readonly from: string;
  readonly to: string;
}
export interface DraftRenumber extends DraftMove {
  /** The History commit publishes the move in the same transaction as the project. */
  readonly commit: string;
  readonly before: string;
  readonly after: string;
}
export type RenumberReceipt = DraftRenumber & {
  readonly owner: string;
  readonly applied: boolean;
  /** Accepted world used for a three-way merge if the rebase journal write fails. */
  readonly worldBase?: string | null;
  readonly worldBefore?: string | null;
};

export function partDraftManifestKey(projectId: string): string {
  return `part-drafts/${projectId}`;
}

export function partDraftManifest(
  projectId: string,
  keys: readonly string[],
  retirements?: PartDraftRetirements,
) {
  const retired = [...(retirements?.receipts ?? [])];
  const discarded = [...(retirements?.discarded ?? [])];
  return {
    projectId,
    format: "monotio.agi.part-drafts",
    version: 1,
    keys,
    ...(retired.length ? { retired } : {}),
    ...(discarded.length ? { discarded } : {}),
  };
}

export interface ImportedPartDraft {
  readonly baseImage: string;
  readonly recovery: DraftRecovery;
}

/** The body's creation transaction installs the drafts under its new lifetime. */
export function importedPartDraftRows(
  projectId: string,
  lifetime: string,
  baseImage: string,
  recovery: DraftRecovery,
) {
  const manifest = partDraftManifestKey(projectId);
  const operations = new Map(
    recovery.groups.flatMap((group) => group.map((key) => [key, group] as const)),
  );
  const rows = recovery.changes.map(({ key, content, version }): PartDraft => ({
    projectId: `${manifest}/${key}`,
    format: "monotio.agi.part-draft",
    version: 1,
    key,
    lifetime,
    receipt: crypto.randomUUID(),
    parent: null,
    baseImage,
    content,
    editVersion: version,
    operation: operations.get(key),
  }));
  return rows.length === 0
    ? []
    : [
        ...rows,
        partDraftManifest(
          manifest,
          rows.map(({ key }) => key),
        ),
      ];
}

export function readPartDraftKeys(raw: unknown): readonly string[] {
  if (raw === undefined) return [];
  const row = raw as { format?: unknown; version?: unknown; keys?: unknown };
  if (
    row.format !== "monotio.agi.part-drafts" ||
    row.version !== 1 ||
    !Array.isArray(row.keys) ||
    row.keys.some((key: unknown) => typeof key !== "string") ||
    new Set(row.keys).size !== row.keys.length
  )
    throw new Error("This draft version needs a newer app. Reopen after updating.");
  for (const key of row.keys) checkProjectDocumentKey(key);
  return row.keys;
}

export interface PartDraftRetirements {
  /** Receipts of recovery copies already consumed in a committed transaction. */
  readonly receipts: Set<string>;
  /** Receipts from the latest removal, plus any still needed by a sampled child journal. */
  readonly discarded: Map<string, string>;
}

export function readPartDraftRetirements(raw: unknown): PartDraftRetirements {
  const { retired, discarded } = (raw ?? {}) as { retired?: unknown; discarded?: unknown };
  if (
    (retired !== undefined &&
      (!Array.isArray(retired) || retired.some((receipt) => typeof receipt !== "string"))) ||
    (discarded !== undefined &&
      (!Array.isArray(discarded) ||
        discarded.some(
          (entry: unknown) =>
            !Array.isArray(entry) ||
            entry.length !== 2 ||
            typeof entry[0] !== "string" ||
            typeof entry[1] !== "string",
        )))
  )
    throw new Error("This draft is damaged. Download your unsaved edits.");
  const byPart = new Map<string, string>(discarded);
  if (byPart.size !== (discarded?.length ?? 0))
    throw new Error("This draft is damaged. Download your unsaved edits.");
  for (const key of byPart.keys()) checkProjectDocumentKey(key);
  return { receipts: new Set<string>(retired), discarded: byPart };
}
export function readPartDraft(raw: unknown): PartDraft | undefined {
  if (raw === undefined) return undefined;
  const draft = raw as PartDraft;
  if (draft.format !== "monotio.agi.part-draft" || draft.version !== 1)
    throw new Error("This draft version needs a newer app. Reopen after updating.");
  checkProjectDocumentKey(draft.key);
  const move = draft.renumber;
  if (
    typeof draft.receipt !== "string" ||
    typeof draft.lifetime !== "string" ||
    (draft.editVersion !== undefined &&
      (!Number.isSafeInteger(draft.editVersion) || draft.editVersion < 1)) ||
    (draft.operation !== undefined &&
      (!Array.isArray(draft.operation) || !draft.operation.includes(draft.key))) ||
    (draft.parent !== null && typeof draft.parent !== "string") ||
    (draft.content !== null &&
      typeof draft.content !== "string" &&
      !(draft.content instanceof Uint8Array)) ||
    (move !== undefined &&
      (move === null ||
        typeof move.commit !== "string" ||
        typeof move.before !== "string" ||
        typeof move.after !== "string" ||
        typeof move.owner !== "string" ||
        !/^[0-9a-f-]{36}$/.test(move.owner) ||
        typeof move.applied !== "boolean" ||
        (move.worldBase !== undefined &&
          (draft.key !== "world" ||
            (move.worldBase !== null && typeof move.worldBase !== "string"))) ||
        (move.worldBefore !== undefined &&
          (draft.key !== "world" ||
            (move.worldBefore !== null && typeof move.worldBefore !== "string"))) ||
        move.from === move.to))
  )
    throw new Error("This draft is damaged. Download your unsaved edits.");
  if (move !== undefined) {
    checkProjectDocumentKey(move.from);
    checkProjectDocumentKey(move.to);
  }
  for (const key of draft.operation ?? []) checkProjectDocumentKey(key);
  if (readPartBase(draft.basePart) === draft.basePart) return draft;
  const { basePart: _damaged, ...known } = draft;
  return known;
}
