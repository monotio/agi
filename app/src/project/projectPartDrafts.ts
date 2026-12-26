import type { DraftRecovery } from "../../../src/authoring/projectRecoveryCodec.ts";
/** Per-part working copies, with a synchronous journal until IndexedDB acknowledges them. */
import {
  sameProjectContent,
  type ProjectChange,
  type ProjectContent,
} from "../../../src/authoring/projectContent.ts";
import { checkProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import {
  historyLifetimeGuard,
  readBodyRecords,
  StorageFullError,
  updateBodyRecords,
} from "./gameBodyStorage.ts";
import { claimProjectSaveJournal, withUnownedJournal } from "./projectSaveJournal.ts";
import {
  partDraftManifest,
  partDraftManifestKey,
  readPartDraft as readDraft,
  readPartDraftKeys as readKeys,
  readPartDraftRetirements,
  type DraftMove,
  type DraftRenumber,
  type PartBase,
  type PartDraft,
  type PartDraftRetirements,
  type RenumberReceipt,
} from "./projectPartDraftRecords.ts";
import { mergeDocumentDraft } from "./projectDocumentMerge.ts";
import { changeEnd, mergeText } from "./projectTextMerge.ts";
import {
  judgePartDraft,
  partBaseOf,
  partHasEditor,
  samePartContent,
} from "./projectPartDraftRule.ts";
import { rebaseWorldDraft } from "./projectWorld.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import type { ProjectHistory } from "../../../src/authoring/projectHistory.ts";
import type { ProjectHistoryState } from "../../../src/authoring/projectHistoryData.ts";
import { readMusicDocument } from "../../../src/authoring/projectDocuments.ts";
import { pruneRoomLaunches } from "../../../src/authoring/launches.ts";
import { validateAuthoringState } from "../../../src/authoring/authoringState.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import { gameTestUsesRoom } from "../../../src/authoring/gameTestRoomUse.ts";
import { parseGameTests, serializeGameTests } from "../../../src/agent/gameTestFormat.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";

/**
 * Remove a part with its own metadata, and a room with the tests that use it, in the same undoable
 * draft; never rewrite code. `erased` holds what goes, one text for the part and one for each entry
 * that leaves a document shared with other parts.
 */
export function preparePartDraftRemoval(
  snapshot: ProjectSnapshot,
  key: string,
  profile: AgiProfile,
  room?: number,
) {
  const changes: ProjectChange[] = [{ key, content: null }];
  const erased: unknown[] = [partBaseOf(snapshot.read(key)?.content)];
  const documents = snapshot.documents();
  const removedRoom = room ?? (key.startsWith("logic:") ? Number(key.slice(6)) : undefined);
  if (removedRoom !== undefined && typeof documents["world"] === "string") {
    const world = validateAuthoringState({
      version: 1,
      bindings: {},
      world: JSON.parse(documents["world"]),
    }).world;
    const next = pruneRoomLaunches(world, removedRoom);
    const place = world.rooms[removedRoom];
    // Keeping the suggested name is not work, so its mark does not count.
    erased.push(place && { ...place, titleIsDefault: undefined }, world.launches?.[removedRoom]);
    if (Object.hasOwn(world.rooms, String(removedRoom)) || next !== world) {
      delete next.rooms[String(removedRoom)];
      changes.push({ key: "world", content: JSON.stringify(next, null, 2) });
    }
  }
  if (key.startsWith("sound:") && typeof documents["music"] === "string") {
    const { [key.slice(6)]: removed, ...music } = readMusicDocument(documents["music"]);
    erased.push(removed);
    if (removed) changes.push({ key: "music", content: JSON.stringify(music, null, 2) });
  }
  let testNotice = "";
  const tests = documents["tests"];
  if (room !== undefined && tests !== undefined) {
    try {
      const all = parseGameTests(
        typeof tests === "string" ? new TextEncoder().encode(tests) : tests,
        profile,
      ).tests;
      const kept = all.filter((test) => !gameTestUsesRoom(test, room, profile));
      erased.push(...all.filter((test) => !kept.includes(test)));
      if (kept.length < all.length)
        changes.push({
          key: "tests",
          content: new TextDecoder().decode(serializeGameTests(kept)),
        });
    } catch (cause) {
      testNotice = `Tests could not be read. They will be kept. ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  return {
    changes,
    testNotice,
    erased: erased.filter((entry) => entry !== undefined).map((entry) => JSON.stringify(entry)),
  };
}

type Journal = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
const liveJournals = new Map<string, { lifetime: string; pendingReceipts(): string[] }>();
type SavedHistory = Pick<ProjectHistoryState, "commits" | "cursor">;
/** The version an edit was made on, and the one that Redo would have brought. */
type Place = ProjectHistory["place"];
interface DraftEdit {
  before: ProjectChange[];
  after: ProjectChange[];
  version: number;
  place: Place | undefined;
  /** The edits that this step discarded, as they stood on this version and on those before. */
  discarded?: (EditsOnVersion & { left: Map<string | null, EditsOnVersion> }) | undefined;
}
/** The unsaved edits as they stood on one version of the game. */
interface EditsOnVersion {
  readonly drafts: readonly PartDraft[];
  readonly held: ReadonlyMap<string, "waiting" | "removed">;
  readonly combined: ReadonlyMap<string, CombinedText>;
  readonly overlapped: ReadonlySet<string>;
}
interface CombinedText {
  readonly mine: string;
  readonly base: PartBase;
  readonly text: string;
}
/** Local recovery data for edits staged while their parent is being deleted. */
interface DraftDeletion {
  readonly parent: string | null;
  readonly version: number;
  readonly move?: {
    readonly key: string;
    readonly receipt: string | null;
    readonly parent?: string | null;
  };
}
/** The two predecessors and exact destination receipt of an in-flight draft move. */
interface DraftArrival extends DraftMove {
  readonly owner: string;
  readonly sourceParent: string | null;
  readonly parent: string | null;
  readonly receipt: string | null;
}
const draftConflict = "A draft changed in another tab. Download your unsaved edits, then reopen.";
const closedTabConflict =
  "A draft changed in another tab that is now closed. Download your unsaved edits to keep both versions, then choose Discard changes.";
/** Another page changed the same edits or the same game: this page must not write over it. */
class PartDraftConflict extends Error {}
const moveConflictError =
  "Both resource numbers have new drafts. Resolve the edits before retrying.";

interface TransferJournal {
  readonly provisional?: true;
  readonly seedReceipt?: string;
}

function transferReceipt(entry: TransferJournal & { receipt: string }): string | undefined {
  const { provisional, seedReceipt } = entry;
  if (
    (provisional !== undefined && provisional !== true) ||
    (seedReceipt !== undefined &&
      (provisional !== true || typeof seedReceipt !== "string" || !seedReceipt.startsWith("seed/")))
  )
    throw new Error("This draft is damaged. Download your unsaved edits.");
  // A metadata rebase gets a new content receipt. Every version of the same
  // fallback shares the seed receipt, including copies of older boolean-only journals.
  return entry.provisional === true ? (entry.seedReceipt ?? `seed/${entry.receipt}`) : undefined;
}

function competingStoredDraft(
  stored: PartDraft | undefined,
  draft: PartDraft,
  writing: string | undefined,
) {
  return stored !== undefined && stored.receipt !== draft.parent && stored.receipt !== writing;
}

function decodeDraftJournal(text: string) {
  const { deletion, arrival, writing, ...raw } = JSON.parse(text) as PartDraft &
    TransferJournal & {
      deletion?: Pick<DraftDeletion, "parent" | "move">;
      arrival?: DraftArrival;
      writing?: string;
    };
  if (arrival !== undefined) {
    if (
      arrival === null ||
      (arrival.to !== raw.key && arrival.from !== raw.key) ||
      arrival.from === arrival.to ||
      typeof arrival.owner !== "string" ||
      !/^[0-9a-f-]{36}$/.test(arrival.owner) ||
      (arrival.receipt !== null && typeof arrival.receipt !== "string") ||
      (arrival.parent !== null && typeof arrival.parent !== "string") ||
      (arrival.sourceParent !== null && typeof arrival.sourceParent !== "string")
    )
      throw new Error("This draft is damaged. Download your unsaved edits.");
    checkProjectDocumentKey(arrival.from);
    checkProjectDocumentKey(arrival.to);
  }
  const { provisional: _provisional, seedReceipt: _seedReceipt, ...part } = raw;
  const content = raw.content === null ? null : readProjectWorkspace(raw.content)[raw.key];
  if (writing !== undefined && typeof writing !== "string")
    throw new Error("This draft is damaged. Download your unsaved edits.");
  return {
    draft: readDraft({ ...part, content })!,
    deletion,
    arrival,
    writing,
    seedReceipt: transferReceipt(raw),
  };
}

function savedHistoryAncestors(history: SavedHistory | undefined): ReadonlySet<string> {
  const parents = new Map(history?.commits.map(({ id, parent }) => [id, parent]));
  const commits = new Set<string>();
  for (let id = history?.cursor; id && parents.has(id) && !commits.has(id); id = parents.get(id))
    commits.add(id);
  return commits;
}

/** The Studio owner can supply pending edits even when its journal write was refused. */
interface PartDraftJournalSample {
  readonly entries: ReadonlyMap<string, string>;
  readonly knownReceipts: ReadonlySet<string>;
  readonly blocked: boolean;
}

export type PartDraftJournalReader = () => PartDraftJournalSample | undefined;

interface DraftBackupBase {
  readonly image: string;
  readonly documents: Readonly<Record<string, ProjectContent>>;
  readonly history: SavedHistory;
}

interface PartDraftRecoveryCapture {
  readonly recovery: DraftRecovery;
  readonly receipts: string;
  /** Parts whose edit waits for the creator's choice. The recovery leaves them out. */
  readonly waiting: readonly string[];
}

function readBackupJournals(prefix: string, reader?: PartDraftJournalReader) {
  const entries = new Map<string, string>();
  if (typeof localStorage !== "undefined") {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const text = localStorage.getItem(key);
      if (text !== null) entries.set(key, text);
    }
  }
  const owner = reader?.();
  for (const [key, raw] of owner?.entries ?? []) entries.set(key, raw);
  return { entries, owner };
}

async function hasUnconfirmedDraftWriter(prefix: string): Promise<boolean> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks?.query) return true;
  const { held, pending } = await locks.query();
  return [...(held ?? []), ...(pending ?? [])].some(
    ({ name }) => name?.startsWith(prefix) && !liveJournals.has(name),
  );
}

type DecodedDraftJournal = ReturnType<typeof decodeDraftJournal>;

function retiredDraft(
  draft: Pick<PartDraft, "key" | "receipt"> & { seedReceipt?: string | undefined },
  retirements: PartDraftRetirements,
  seedReceipt = draft.seedReceipt,
): boolean {
  return (
    retirements.receipts.has(draft.receipt) ||
    (seedReceipt !== undefined && retirements.receipts.has(seedReceipt)) ||
    retirements.discarded.get(draft.key) === draft.receipt
  );
}

function retireJournalEntry(
  entry: { receipt: string; seedReceipt: string | undefined },
  retirements: PartDraftRetirements,
) {
  retirements.receipts.add(entry.receipt);
  if (entry.seedReceipt) retirements.receipts.add(entry.seedReceipt);
}

function followsDiscard(
  key: string,
  parent: string | null,
  current: PartDraft | undefined,
  retirements: PartDraftRetirements,
): boolean {
  return current === undefined && parent !== null && retirements.discarded.get(key) === parent;
}

function recoveredJournalPart(
  entry: DecodedDraftJournal,
  stored: ReadonlyMap<string, PartDraft>,
): PartDraft | undefined {
  const { draft, deletion } = entry;
  if (deletion?.parent !== draft.parent || stored.has(draft.key)) return draft;
  const destination = deletion.move;
  if (destination === undefined) return { ...draft, parent: null };
  checkProjectDocumentKey(destination.key);
  const receipt = stored.get(destination.key)?.receipt ?? null;
  if (draft.parent === null && receipt === destination.parent) return draft;
  if (receipt !== destination.receipt) return undefined;
  return relocateDraft(draft, destination.key, receipt);
}

function relocateDraft(draft: PartDraft, key: string, parent: string | null): PartDraft {
  // The part it was typed over now lives at the new number, in the game its `baseImage` names.
  const { renumber: _renumber, basePart: _basePart, ...moved } = draft;
  return {
    ...moved,
    key,
    parent,
    projectId: `${draft.projectId.slice(0, draft.projectId.lastIndexOf("/"))}/${key}`,
    operation: draft.operation?.map((member) => (member === draft.key ? key : member)),
  };
}

/** Older move receipts may lack the world needed to merge a surviving local edit. */
function contentAfterMove(draft: PartDraft, world: ProjectContent | undefined) {
  if (draft.key !== "world" || typeof draft.content !== "string") return draft.content;
  const before = draft.renumber?.worldBase;
  return before === undefined
    ? undefined
    : rebaseWorldDraft(before ?? undefined, world, draft.content);
}

/** Read the per-part store without claiming journals, flushing, or applying anything. */
export async function capturePartDraftRecovery<
  T extends {
    readonly rows: readonly { readonly key: string; readonly value: unknown }[];
    readonly retired: PartDraftRetirements;
  } | null,
>(
  projectId: string,
  lifetime: string,
  snapshot: () => Promise<T>,
  readBase: (snapshot: NonNullable<T>) => DraftBackupBase | undefined,
  owner?: PartDraftJournalReader,
): Promise<PartDraftRecoveryCapture | "unconfirmed" | undefined> {
  const manifest = partDraftManifestKey(projectId);
  const prefix = `monotio_agi.${manifest}/`;
  // A tab can hold edits even when it could not write any journal.
  if (await hasUnconfirmedDraftWriter(prefix)) return "unconfirmed";
  const before = readBackupJournals(prefix, owner);
  const captured = await snapshot();
  if (await hasUnconfirmedDraftWriter(prefix)) return "unconfirmed";
  const after = readBackupJournals(prefix, owner);
  if (captured === null || before.owner?.blocked || after.owner?.blocked) return undefined;

  const stored = new Map<string, PartDraft>();
  for (const { key, value } of captured.rows) {
    const row = readDraft(value);
    if (row === undefined || row.key !== key || row.projectId !== `${manifest}/${key}`)
      throw new Error("This draft is damaged. Download your unsaved edits.");
    if (row.lifetime !== lifetime) return undefined;
    stored.set(key, row);
  }
  if (
    (before.owner?.entries.size || after.owner?.entries.size) &&
    [...stored.values()].some(
      ({ receipt }) =>
        !before.owner?.knownReceipts.has(receipt) && !after.owner?.knownReceipts.has(receipt),
    )
  )
    return undefined;
  const journals = new Map([...before.entries, ...after.entries]);
  const retiredSeedReceipts = new Set<string>();
  const entries = [...journals].flatMap(([path, text]) => {
    const entry = decodeDraftJournal(text);
    if (entry.draft.lifetime !== lifetime) return [];
    if (
      !path.endsWith(`/${entry.draft.key}`) ||
      entry.draft.projectId !== `${manifest}/${entry.draft.key}`
    )
      throw new Error("This draft is damaged. Download your unsaved edits.");
    if (retiredDraft(entry.draft, captured.retired, entry.seedReceipt)) {
      if (entry.seedReceipt) retiredSeedReceipts.add(entry.draft.receipt);
      return [];
    }
    const earlier = before.entries.get(path);
    return [
      {
        ...entry,
        owner: path.slice(0, path.lastIndexOf("/")),
        supersedes:
          earlier === undefined || earlier === text
            ? undefined
            : decodeDraftJournal(earlier).draft.receipt,
      },
    ];
  });
  const destinationParts = new Set(
    entries.filter((entry) => !entry.seedReceipt).map((entry) => entry.draft.key),
  );
  const availableReceipts = new Set([
    ...retiredSeedReceipts,
    ...[...stored.values()].map(({ receipt }) => receipt),
    ...entries.map(({ draft }) => draft.receipt),
  ]);
  for (const [key, writer] of liveJournals) {
    if (!key.startsWith(prefix) || writer.lifetime !== lifetime) continue;
    if (writer.pendingReceipts().some((receipt) => !availableReceipts.has(receipt)))
      return "unconfirmed";
  }
  if (stored.size === 0 && entries.length === 0)
    return { recovery: { changes: [], groups: [] }, receipts: "", waiting: [] };
  const base = readBase(captured);
  if (base === undefined) return undefined;
  const committed = savedHistoryAncestors(base.history);
  const selected = new Map(stored);
  const unsettledOwners = new Set<string>();

  for (const entry of entries) {
    const { draft, arrival } = entry;
    if (
      entry.seedReceipt &&
      (destinationParts.has(draft.key) ||
        competingStoredDraft(stored.get(draft.key), draft, entry.writing))
    )
      continue;
    if (selected.get(draft.key)?.receipt === draft.receipt) continue;
    if (arrival?.from === draft.key) return undefined;
    if (arrival?.to === draft.key) {
      // A late destination edit can only travel alone once the source has
      // settled. Two contenders for the same moved part stay in the browser.
      const source = stored.get(arrival.from);
      if (
        (source !== undefined && !source.renumber?.applied) ||
        entries.some((other) => other.draft.key === arrival.from && !other.draft.renumber?.applied)
      )
        return undefined;
    }
    const candidate = recoveredJournalPart(entry, stored);
    if (candidate === undefined) return undefined;
    const current = selected.get(candidate.key);
    if (current?.receipt === candidate.receipt) continue;
    const move = draft.renumber;
    if (
      move?.applied &&
      committed.has(move.commit) &&
      (current === undefined || (candidate.key === move.to && current.receipt !== draft.parent))
    )
      continue;
    if (current?.parent === candidate.receipt) continue;
    if (
      (current?.receipt ?? null) !== candidate.parent &&
      !followsDiscard(candidate.key, candidate.parent, current, captured.retired) &&
      (current === undefined ||
        (current.receipt !== entry.supersedes && current.receipt !== entry.writing))
    )
      return undefined;
    unsettledOwners.add(entry.owner);
    selected.set(candidate.key, candidate);
  }
  if (unsettledOwners.size > 1) return undefined;

  const projected = new Map<string, PartDraft>();
  const waiting = new Map<string, string>();
  for (const draft of selected.values()) {
    const move = draft.renumber;
    let { key, content, baseImage, operation } = draft;
    if (move !== undefined && committed.has(move.commit)) {
      if (move.after !== base.image && baseImage !== base.image) return undefined;
      if (move.applied) continue;
      operation = operation?.map((key) => (key === move.from ? move.to : key));
      if (key === move.from) key = move.to;
      if (baseImage === move.before && move.after === base.image) {
        const rebased = contentAfterMove(draft, base.documents["world"]);
        if (rebased === undefined) return undefined;
        content = rebased;
        baseImage = move.after;
      }
    } else if (move !== undefined && move.before === base.image && baseImage === move.after) {
      if (key === "world") {
        if (move.worldBefore === undefined) return undefined;
        content = move.worldBefore ?? content;
      }
      baseImage = move.before;
    }
    const game = base.documents[key];
    if (samePartContent(key, content, game)) continue;
    if (projected.has(key) || waiting.has(key)) return undefined;
    const earlier = baseImage !== base.image;
    if (earlier && move !== undefined) return undefined;
    // Typed over an earlier game, or set apart from a change this game made: the edit is
    // judged by its own part, as the workspace judges it on opening.
    if (earlier || (move === undefined && draft.basePart !== undefined)) {
      const verdict = judgePartDraft({ key, base: draft.basePart, game, draft: content });
      if (verdict === "remove") continue;
      if (verdict === "choose") {
        waiting.set(key, draft.receipt);
        continue;
      }
      if (verdict === "merge") {
        content = mergeDocumentDraft(key, undefined, game, content).content;
        if (samePartContent(key, content, game)) continue;
      }
    }
    projected.set(key, { ...draft, content, operation });
  }
  // An edit made together with one that waits still travels. Its group names only what travels.
  const groups = mergeDraftOperations(
    [...projected.values()].flatMap(({ operation }) =>
      operation === undefined ? [] : [operation.filter((key) => projected.has(key))],
    ),
  );
  return {
    recovery: {
      changes: [...projected].map(([key, { content, editVersion }]) => ({
        key,
        content,
        version: editVersion ?? 1,
      })),
      groups,
    },
    receipts: [...projected]
      .map(([key, { receipt }]) => `${key}/${receipt}`)
      .concat([...waiting].map(([key, receipt]) => `waiting/${key}/${receipt}`))
      .sort()
      .join("\n"),
    waiting: [...waiting.keys()],
  };
}

function mergeDraftOperations(operations: readonly (readonly string[])[]): string[][] {
  const groups: Set<string>[] = [];
  for (const operation of operations) {
    const merged = new Set(operation);
    if (merged.size < 2) continue;
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index]!;
      if (![...group].some((key) => merged.has(key))) continue;
      for (const key of group) merged.add(key);
      groups.splice(index, 1);
    }
    groups.push(merged);
  }
  return groups.map((group) => [...group]);
}

interface TransferredPartDraftEntry {
  readonly key: string;
  readonly draftReceipt: string;
  readonly storedReceipt: string | null;
  readonly content: ProjectContent | null;
  readonly baseImage: string | undefined;
  readonly basePart?: PartDraft["basePart"];
  readonly renumber: PartDraft["renumber"];
  readonly editVersion: number;
  readonly recoveryVersion?: PartDraft["editVersion"];
  readonly operation?: PartDraft["operation"];
}
interface ActiveDraftRenumber {
  readonly operation: DraftRenumber;
  readonly version: number;
}
interface TransferredPartDraftSnapshot {
  readonly blocked: boolean;
  readonly entries: readonly TransferredPartDraftEntry[];
  readonly past: readonly DraftEdit[];
  readonly future: readonly DraftEdit[];
  readonly renumber?: ActiveDraftRenumber | undefined;
  readonly editVersion: number;
}
/** Parts held as text that a line merge can combine: LOGIC, picture source and the Notes. */
const TEXT_PART = /^(?:(?:logic|picture):\d+|notes)$/;
/** A pause this long between two keys starts a new Undo step. A beginner looks for the next key. */
const TYPING_PAUSE_MS = 1000;
const lineCount = (text: string): number => text.split("\n").length;
/** The game on one side of a change, with its parts. */
interface GameStep {
  readonly documentId: string;
  readonly world: ProjectContent | undefined;
  read(key: string): ProjectContent | undefined;
}
interface PartDraftTransferSource {
  readonly opened: Place | undefined;
  readonly left: Map<string | null, EditsOnVersion>;
  isReady(): boolean;
  isBlocked(): boolean;
  changes(): readonly ProjectChange[];
  synchronousTransferSnapshot(): TransferredPartDraftSnapshot | undefined;
  snapshotForTransfer(): Promise<TransferredPartDraftSnapshot>;
  retire(
    copied: readonly Pick<TransferredPartDraftEntry, "key" | "draftReceipt" | "storedReceipt">[],
  ): Promise<void>;
  dispose(): void;
}
function cloneChanges(changes: readonly ProjectChange[]): ProjectChange[] {
  return changes.map(({ key, content }) => ({
    key,
    content: content instanceof Uint8Array ? content.slice() : content,
  }));
}
const copySteps = (steps: readonly DraftEdit[]): DraftEdit[] =>
  steps.map((step) => ({
    ...step,
    before: cloneChanges(step.before),
    after: cloneChanges(step.after),
  }));
export function openProjectDrafts(input: {
  projectId: string;
  lifetime: string;
  journal?: Journal;
  changed?(): void;
  delay?: number;
  currentImage?(): string;
  /** Where the game stands in History. Without it every edit counts as made on this version. */
  place?(): Place;
  savedHistory?: SavedHistory;
  canWrite?(): boolean;
  /** The game's part as it stands. Every edit is judged against its own part. */
  read(key: string): ProjectContent | undefined;
  /**
   * Whether a LOGIC or picture source compiles among the parts `read` gives. A combined text
   * that stops compiling where the creator's own text did is not kept; the part waits.
   */
  compiles?(
    key: string,
    source: string,
    read: (key: string) => ProjectContent | undefined,
  ): boolean;
  transferFrom?: PartDraftTransferSource;
}) {
  const storage = input.journal ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  const manifest = partDraftManifestKey(input.projectId);
  const prefix = `monotio_agi.${manifest}/`;
  const client = crypto.randomUUID();
  const clientKey = `${prefix}${client}`;
  const drafts: Record<string, PartDraft> = {};
  const receipts: Record<string, string> = {};
  const recoveredJournals: Record<string, { key: string; raw: string }[]> = {};
  /** Edits of closed tabs that took another course than the stored edit of the same part. */
  const leftovers: { key: string; path: string; raw: string; content: ProjectContent | null }[] =
    [];
  const pending = new Set<string>();
  /**
   * Edits kept out of `changes()`: `waiting` for the creator to choose between the edit and the
   * game's version of the part, or `removed` because nothing of the creator's is in them.
   */
  const held = new Map<string, "waiting" | "removed">();
  const heldAs = (key: string) => (Object.hasOwn(drafts, key) ? held.get(key) : undefined);
  const readPart = input.read;
  const creatorVersions = new Map<string, number>();
  const deleting = new Map<string, DraftDeletion>();
  const writing = new Map<string, string>();
  let arriving: DraftArrival | undefined;
  const localKeys = new Set<string>();
  const seedReceipts = new Map<string, string>();
  const unseededLocalBefore = new Map<string, { key: string; content: ProjectContent | null }>();
  /** Documents merged with the game's, where the creator's version stayed in an entry both changed. */
  const overlapped = new Set<string>();
  /** Waiting parts whose typed-over text is unknown: the game may or may not have changed them. */
  const unknownBase = new Set<string>();
  /**
   * Text parts whose edit was combined with a change the game made, with the creator's own
   * text and the part it was typed over, so the two can be set apart again.
   */
  const combined = new Map<string, CombinedText>();
  /** The mark holds only while the edit is still the combined text. */
  const combinedAt = (key: string) => {
    const mark = combined.get(key);
    return mark !== undefined && !held.has(key) && drafts[key]?.content === mark.text
      ? mark
      : undefined;
  };
  const wait = (key: string, base: PartBase | undefined): void => {
    held.set(key, "waiting");
    if (base === undefined) unknownBase.add(key);
    else unknownBase.delete(key);
  };
  const pendingRebases: {
    before: GameStep;
    after: GameStep;
    applied?: readonly string[] | undefined;
  }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  let disposed = false;
  let settledReady = false;
  let seededHistory = false;
  let pendingRetirement:
    | {
        readonly previous: PartDraftTransferSource;
        readonly entries: readonly Pick<
          TransferredPartDraftEntry,
          "key" | "draftReceipt" | "storedReceipt"
        >[];
      }
    | undefined;
  let error = "";
  let busy = false;
  let blocked = false;
  /** The last save was refused because another page wrote first. */
  let refused = false;
  const past: DraftEdit[] = [];
  const future: DraftEdit[] = [];
  let place = input.place?.();
  /** Where an edit without steps stands: it was there when the page opened. */
  let opened = input.transferFrom?.opened ?? place;
  /** The edits as they were when the game left a version, for the way back to it. */
  const left = input.transferFrom?.left ?? new Map<string | null, EditsOnVersion>();
  /** The Undo step that typing still adds to: its part, its line and the latest key. */
  let typing: { key: string; line: number; at: number } | undefined;
  let creatorEditVersion = 0;
  let renumber: ActiveDraftRenumber | undefined;
  /** The part a number change put at the new number, which a later edit there stands on. */
  let landed: { readonly key: string; readonly base: PartBase } | undefined;
  /** An edit that follows its part to a new number stands on the part the move put there. */
  const relocate = (draft: PartDraft, key: string, parent: string | null): PartDraft => ({
    ...relocateDraft(draft, key, parent),
    ...(landed?.key === key ? { basePart: landed.base } : {}),
  });
  let recoveredRenumber: RenumberReceipt | undefined;
  const savedCommits = savedHistoryAncestors(input.savedHistory);
  const observers = new Set<() => void>();
  const notify = () => {
    input.changed?.();
    for (const observer of observers) observer();
  };
  const journalKey = (key: string) => `${prefix}${client}/${key}`;
  const journalKeys = () =>
    Array.from({ length: storage?.length ?? 0 }, (_, index) => storage!.key(index)).filter(
      (key): key is string => key?.startsWith(prefix) === true,
    );
  const journalOwner = (key: string) => key.slice(0, key.lastIndexOf("/"));
  function journalPart(key: string, raw: string | null) {
    if (raw === null) return undefined;
    try {
      const entry = JSON.parse(raw) as (PartDraft & TransferJournal) | null;
      if (
        entry?.format === "monotio.agi.part-draft" &&
        entry.version === 1 &&
        entry.lifetime === input.lifetime &&
        entry.projectId === `${manifest}/${entry.key}` &&
        key.endsWith(`/${entry.key}`) &&
        typeof entry.receipt === "string"
      )
        return {
          path: key,
          raw,
          key: entry.key,
          receipt: entry.receipt,
          parent: entry.parent,
          seedReceipt: transferReceipt(entry),
        };
    } catch {
      // Unreadable journals stay recoverable under their original keys.
    }
    return undefined;
  }
  function sampleRetirements(raw: unknown, part?: string, recoveredPaths?: ReadonlySet<string>) {
    const retirements = readPartDraftRetirements(raw);
    const paths = journalKeys();
    const journals = new Map(
      paths.flatMap((path) => {
        if (
          part !== undefined &&
          retirements.receipts.size === 0 &&
          !path.endsWith(`/${part}`) &&
          !recoveredPaths?.has(path)
        )
          return [];
        const entry = journalPart(path, storage!.getItem(path));
        return entry === undefined ? [] : [[path, entry]];
      }),
    );
    if (storage !== undefined && retirements.receipts.size > 0) {
      const observed = new Set(
        [...journals.values()].flatMap(({ receipt, seedReceipt }) =>
          seedReceipt ? [receipt, seedReceipt] : [receipt],
        ),
      );
      // Recovery copies to its own path before removing the old one.
      // Keep retirements if the journal list changed during the sample.
      const after = new Set(journalKeys());
      if (after.size === paths.length && paths.every((path) => after.has(path)))
        for (const receipt of retirements.receipts)
          if (!observed.has(receipt)) retirements.receipts.delete(receipt);
    }
    return { retirements, journals };
  }
  function leftBy(entry: { path: string; raw: string }): boolean {
    return leftovers.some((left) => left.path === entry.path && left.raw === entry.raw);
  }
  function ownsJournal(key: string, entry: NonNullable<ReturnType<typeof journalPart>>) {
    return (
      entry.path === journalKey(key) ||
      recoveredJournals[key]?.some((copy) => copy.key === entry.path && copy.raw === entry.raw) ===
        true
    );
  }
  function matchesReceipt(
    receipt: string,
    local: string | undefined,
    previous: PartDraft | undefined,
  ) {
    return receipt === local || receipt === previous?.receipt || receipt === previous?.parent;
  }
  function provisionalTransfer(key: string) {
    return localKeys.has(key) ? undefined : seedReceipts.get(key);
  }
  function encode(draft: PartDraft): string {
    const deletion = deleting.get(draft.key);
    const predecessor = writing.get(draft.key);
    const seedReceipt = provisionalTransfer(draft.key);
    return JSON.stringify({
      ...draft,
      ...(seedReceipt && { provisional: true, seedReceipt }),
      ...(predecessor === undefined || predecessor === draft.receipt
        ? {}
        : { writing: predecessor }),
      ...(arriving?.to === draft.key || (blocked && arriving?.from === draft.key)
        ? { arrival: arriving }
        : {}),
      ...(deletion?.parent === draft.parent &&
      (creatorVersions.get(draft.key) ?? 0) > deletion.version
        ? { deletion: { parent: deletion.parent, move: deletion.move } }
        : {}),
      content:
        draft.content === null ? null : writeProjectWorkspace({ [draft.key]: draft.content }),
    });
  }
  function writeRecoveryCopy(draft: PartDraft): boolean {
    try {
      storage?.setItem(journalKey(draft.key), encode(draft));
      return true;
    } catch {
      error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
      return false;
    }
  }
  function checkWriter(): void {
    if (disposed) throw new Error("Open this project again to save changes.");
    if (input.canWrite?.() === false)
      throw new PartDraftConflict(
        "The game changed in another tab. Download your unsaved edits, then reopen.",
      );
  }
  async function claimRecovery(owner: string, recover: () => Promise<void> | void): Promise<void> {
    if (liveJournals.has(owner)) return;
    if (typeof navigator !== "undefined" && navigator.locks)
      await withUnownedJournal(owner, recover);
    else await recover();
  }
  function retainJournal(part: string, key: string, raw = storage?.getItem(key)): void {
    if (raw != null) (recoveredJournals[part] ??= []).push({ key, raw });
  }
  function removeSettledJournal(key: string, raw: string): void {
    try {
      if (storage!.getItem(key) === raw) storage!.removeItem(key);
    } catch {
      // The durable receipt still prevents replay if the journal cannot be removed.
    }
  }
  async function retireJournals(journals: readonly { key: string; raw: string }[]): Promise<void> {
    for (const { key, raw } of journals) {
      const owner = journalOwner(key);
      const retire = () => {
        if (!disposed && storage?.getItem(key) === raw) storage.removeItem(key);
      };
      if (owner === clientKey) retire();
      else await claimRecovery(owner, retire);
    }
  }
  function detachRecoveredJournals(part: string) {
    const entries = recoveredJournals[part] ?? [];
    delete recoveredJournals[part];
    return entries;
  }
  function retireOwnJournal(part: string, receipt: string | undefined): void {
    if (disposed || receipt === undefined || storage === undefined) return;
    const key = journalKey(part);
    if (journalPart(key, storage.getItem(key))?.receipt === receipt) storage.removeItem(key);
  }
  /** An edit inside a number change keeps the whole-game check until the move settles. */
  function moving(draft: PartDraft): boolean {
    const move = draft.renumber;
    return (
      move !== undefined &&
      !(savedCommits.has(move.commit) && move.commit !== recoveredRenumber?.commit)
    );
  }
  /**
   * Judge one edit against its own part of the game as it stands. Writes nothing: a document
   * merged here is held in memory and its stored record follows with the next save.
   */
  function judge(draft: PartDraft): PartDraft {
    const { key } = draft;
    held.delete(key);
    overlapped.delete(key);
    const image = input.currentImage?.();
    // A row that names no game at all stays as it is.
    if (draft.basePart === undefined && (draft.baseImage === undefined || image === undefined))
      return draft;
    const game = readPart(key);
    const base =
      draft.basePart !== undefined
        ? draft.basePart
        : draft.baseImage === image
          ? partBaseOf(game)
          : undefined;
    const verdict = judgePartDraft({ key, base, game, draft: draft.content });
    if (verdict === "choose") wait(key, base);
    else if (verdict === "remove") held.set(key, "removed");
    else if (verdict === "merge") {
      // Only a hash of the text the edit was typed over is left, so nothing is taken out.
      const merged = mergeDocumentDraft(key, undefined, game, draft.content);
      if (merged.overlap) overlapped.add(key);
      const { baseImage: _older, ...kept } = draft;
      return (drafts[key] = {
        ...kept,
        ...(image === undefined ? {} : { baseImage: image }),
        basePart: partBaseOf(game),
        content: merged.content,
      });
    }
    return draft;
  }
  function fromOlderGame(entry: Pick<TransferredPartDraftEntry, "baseImage">): boolean {
    return (
      entry.baseImage !== undefined &&
      input.currentImage !== undefined &&
      entry.baseImage !== input.currentImage()
    );
  }
  /** An edit from an older game is carried when its own part can be judged. */
  function carries(entry: Pick<TransferredPartDraftEntry, "baseImage" | "renumber">): boolean {
    return !fromOlderGame(entry) || entry.renumber === undefined;
  }
  function carried(entry: TransferredPartDraftEntry): PartDraft {
    const draft: PartDraft = {
      projectId: `${manifest}/${entry.key}`,
      format: "monotio.agi.part-draft",
      version: 1,
      key: entry.key,
      lifetime: input.lifetime,
      receipt: crypto.randomUUID(),
      parent: null,
      baseImage: fromOlderGame(entry)
        ? entry.baseImage
        : (input.currentImage?.() ?? entry.baseImage),
      ...(entry.basePart === undefined ? {} : { basePart: entry.basePart }),
      renumber: entry.renumber && { ...entry.renumber, owner: client },
      editVersion: entry.recoveryVersion,
      operation: entry.operation,
      content: entry.content instanceof Uint8Array ? entry.content.slice() : entry.content,
    };
    drafts[entry.key] = draft;
    return draft.renumber === undefined ? judge(draft) : draft;
  }
  /** Outside a number change, steps from another store are older than every edit made here. */
  const received = (steps: readonly DraftEdit[]) =>
    copySteps(steps).map((step) => (renumber === undefined ? { ...step, version: 0 } : step));
  const initialTransfer = input.transferFrom?.synchronousTransferSnapshot();
  if (
    initialTransfer !== undefined &&
    !initialTransfer.blocked &&
    (initialTransfer.entries.length + initialTransfer.past.length > 0 ||
      initialTransfer.renumber !== undefined) &&
    initialTransfer.entries.every(carries)
  ) {
    renumber = initialTransfer.renumber;
    if (renumber !== undefined) creatorEditVersion = initialTransfer.editVersion;
    // A carried part is a fallback until the remix checks its rows and journal receipts.
    for (const entry of initialTransfer.entries) {
      const draft = carried(entry);
      if (renumber !== undefined) creatorVersions.set(entry.key, entry.editVersion);
      seedReceipts.set(entry.key, `seed/${draft.receipt}`);
      pending.add(entry.key);
    }
    past.push(...received(initialTransfer.past));
    future.push(...received(initialTransfer.future));
    seededHistory = true;
  }
  const ownership = claimProjectSaveJournal(clientKey);
  liveJournals.set(clientKey, {
    lifetime: input.lifetime,
    pendingReceipts: () => [...pending].map((key) => drafts[key]!.receipt),
  });
  for (const key of seedReceipts.keys()) writeRecoveryCopy(drafts[key]!);
  const ready = readBodyRecords(manifest, (raw) =>
    readKeys(raw).map((key) => `${manifest}/${key}`),
  ).then(async (snapshot) => {
    await ownership.ready;
    if (disposed) {
      input.transferFrom?.dispose();
      settledReady = true;
      return;
    }
    const destinationKeys = new Set<string>();
    const retirements = readPartDraftRetirements(snapshot.head);
    const stored = new Map<string, PartDraft>();
    function inspectBase(draft: PartDraft): void {
      if (
        draft.baseImage !== undefined &&
        input.currentImage &&
        draft.baseImage !== input.currentImage()
      ) {
        blocked = true;
        error = "The game changed in another tab. Download your unsaved edits, then reopen.";
      }
    }
    for (const raw of snapshot.records.values()) {
      const draft = readDraft(raw);
      if (draft === undefined || draft.lifetime !== input.lifetime) continue;
      stored.set(draft.key, draft);
      receipts[draft.key] = draft.receipt;
      destinationKeys.add(draft.key);
      if (provisionalTransfer(draft.key)) {
        // Another tab already saved a draft under the destination; discard the provisional seed.
        seedReceipts.delete(draft.key);
        drafts[draft.key] = draft;
        pending.delete(draft.key);
        storage?.removeItem(journalKey(draft.key));
        continue;
      }
      const local = drafts[draft.key];
      drafts[draft.key] = local ? { ...local, parent: draft.receipt } : draft;
      if (local) {
        try {
          storage?.setItem(journalKey(draft.key), encode(drafts[draft.key]!));
        } catch {
          error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
        }
      }
    }
    // A terminated page may have journaled a part before opening its IDB transaction.
    const recover = (
      key: string,
      {
        draft,
        deletion,
        arrival,
        writing,
        raw,
        seedReceipt,
      }: DecodedDraftJournal & { raw: string },
    ) => {
      let recovered = draft;
      if (recovered.lifetime !== input.lifetime) return;
      if (
        seedReceipt &&
        (competingStoredDraft(stored.get(draft.key), draft, writing) ||
          localKeys.has(draft.key) ||
          journalKeys().some((path) => {
            if (!path.endsWith(`/${draft.key}`)) return false;
            const entry = journalPart(path, storage!.getItem(path));
            return entry !== undefined && !entry.seedReceipt && !retiredDraft(entry, retirements);
          }))
      ) {
        removeSettledJournal(key, raw);
        return;
      }
      if (arrival?.from === draft.key) {
        blocked = true;
        error = draftConflict;
        return;
      }
      const parentDeleted =
        deletion != null && deletion.parent === draft.parent && !Object.hasOwn(drafts, draft.key);
      if (parentDeleted && deletion.move !== undefined) {
        const destination = deletion.move;
        checkProjectDocumentKey(destination.key);
        const current = receipts[destination.key] ?? null;
        // With the original parents still in storage, History recovery can redo the move.
        if (draft.parent !== null || current !== destination.parent) {
          if (current !== destination.receipt) {
            blocked = true;
            error = draftConflict;
            return;
          }
          recovered = relocateDraft(draft, destination.key, current);
        }
      }
      destinationKeys.add(recovered.key);
      if (
        !seedReceipt &&
        provisionalTransfer(recovered.key) &&
        !Object.hasOwn(receipts, recovered.key)
      ) {
        seedReceipts.delete(recovered.key);
        delete drafts[recovered.key];
        held.delete(recovered.key);
        pending.delete(recovered.key);
        storage!.removeItem(journalKey(recovered.key));
      }
      const current = drafts[recovered.key];
      const move = recovered.renumber;
      const moveSaved = move !== undefined && savedCommits.has(move.commit);
      // History already contains the old destination. After cleanup the moved
      // draft can occupy that slot before the page retires the old journal.
      const alreadyApplied =
        moveSaved &&
        move.applied &&
        (current === undefined ||
          (recovered.key === move.to && current.receipt !== recovered.parent));
      if (
        receipts[recovered.key] === recovered.receipt ||
        stored.get(recovered.key)?.parent === recovered.receipt ||
        alreadyApplied
      )
        removeSettledJournal(key, raw);
      else if (current?.receipt === recovered.receipt) retainJournal(recovered.key, key, raw);
      else if (
        (current?.receipt ?? null) === recovered.parent ||
        followsDiscard(recovered.key, recovered.parent, current, retirements) ||
        (writing !== undefined && current?.receipt === writing) ||
        (parentDeleted && deletion.move === undefined)
      ) {
        recovered = { ...recovered, parent: current?.receipt ?? null };
        if (seedReceipt) seedReceipts.set(recovered.key, seedReceipt);
        drafts[recovered.key] = recovered;
        pending.add(recovered.key);
        try {
          storage!.setItem(journalKey(recovered.key), encode(recovered));
          if (storage!.getItem(key) === raw) storage!.removeItem(key);
        } catch {
          retainJournal(recovered.key, key, raw);
          error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
        }
      } else {
        // The tab that wrote this is closed, and the stored edit took another course. The
        // page shows the stored edit. This one stays in its journal for Download unsaved
        // edits until the creator discards.
        leftovers.push({ key: recovered.key, path: key, raw, content: recovered.content });
        if (!blocked) error = closedTabConflict;
        blocked = true;
      }
    };
    // The destination can be typed into after the transaction chose the source
    // draft to move. Inspect both journals before consuming either one.
    const recoverArrivals = (
      entries: ReadonlyMap<string, ReturnType<typeof decodeDraftJournal>>,
    ) => {
      const handled = new Set<string>();
      for (const [key, { draft, arrival }] of entries) {
        if (arrival?.to !== draft.key || draft.lifetime !== input.lifetime) continue;
        const { from, to, sourceParent, parent, receipt } = arrival;
        const source = receipts[from] ?? null;
        const destination = receipts[to] ?? null;
        const couldHaveCommitted =
          source === null &&
          destination === receipt &&
          (draft.parent === parent || draft.parent === receipt);
        const originalParents =
          source === sourceParent && destination === parent && draft.parent === parent;
        const sources = [...entries].filter(
          ([, { draft, deletion, arrival: sourceArrival }]) =>
            draft.key === from &&
            draft.lifetime === input.lifetime &&
            draft.parent === sourceParent &&
            ((deletion?.parent === sourceParent &&
              deletion.move?.key === to &&
              deletion.move.receipt === receipt &&
              deletion.move.parent === parent) ||
              (sourceArrival?.owner === arrival.owner &&
                sourceArrival.from === from &&
                sourceArrival.to === to &&
                sourceArrival.sourceParent === sourceParent &&
                sourceArrival.parent === parent &&
                sourceArrival.receipt === receipt)),
        );
        const storedSource = drafts[from];
        const sourceMove = storedSource?.renumber;
        const lateOriginal =
          originalParents &&
          sourceMove?.from === from &&
          sourceMove.to === to &&
          sourceMove.owner === arrival.owner &&
          !sourceMove.applied &&
          savedCommits.has(sourceMove.commit);
        const moved = couldHaveCommitted && receipt !== null ? drafts[to] : undefined;
        const latestSource = sources[0]?.[1].draft ?? (lateOriginal ? storedSource : moved);
        if (
          latestSource === undefined &&
          (originalParents || (couldHaveCommitted && receipt === null))
        )
          continue;
        handled.add(key);
        for (const [sourceKey] of sources) handled.add(sourceKey);
        if (
          (!originalParents && !couldHaveCommitted) ||
          latestSource === undefined ||
          arriving !== undefined ||
          storedSource?.receipt !== receipts[from] ||
          drafts[to]?.receipt !== receipts[to] ||
          sources.some(([, { draft }]) => draft.receipt !== latestSource.receipt)
        ) {
          blocked = true;
          error = draftConflict;
          continue;
        }
        arriving = arrival;
        drafts[from] = relocateDraft(latestSource, from, sourceParent);
        drafts[to] = relocateDraft(draft, to, draft.parent);
        destinationKeys.add(from);
        destinationKeys.add(to);
        // Keep the journal as the recovery record until the creator resolves the edits.
        for (const [sourceKey] of sources) retainJournal(from, sourceKey);
        retainJournal(to, key);
        pending.add(from);
        pending.add(to);
        if (!blocked) error = moveConflictError;
        blocked = true;
      }
      return handled;
    };
    const savedRenumbers = () =>
      Object.values(drafts).flatMap(({ key, baseImage, renumber: move }) =>
        move !== undefined &&
        savedCommits.has(move.commit) &&
        (move.applied || key === move.from || baseImage === move.before)
          ? [move]
          : [],
      );
    const recoveryOwner = (key: string) => {
      try {
        const text = storage!.getItem(key);
        const entry = text === null ? undefined : decodeDraftJournal(text);
        const draft = entry?.draft;
        if (entry?.arrival !== undefined && draft?.lifetime === input.lifetime)
          return `${prefix}${entry.arrival.owner}`;
        const move = draft?.renumber;
        if (
          draft?.lifetime === input.lifetime &&
          move !== undefined &&
          savedCommits.has(move.commit)
        )
          return `${prefix}${move.owner}`;
      } catch {
        // Validate unreadable journals under their own lock during recovery.
      }
      return journalOwner(key);
    };
    const owners = new Set([
      ...journalKeys()
        .filter((key) => journalOwner(key) !== clientKey)
        .map(recoveryOwner),
      ...savedRenumbers().map((move) => `${prefix}${move.owner}`),
    ]);
    for (const owner of owners) {
      await claimRecovery(owner, async () => {
        const keys = journalKeys().filter(
          (key) => journalOwner(key) !== clientKey && recoveryOwner(key) === owner,
        );
        const copyOwners = [...new Set(keys.map(journalOwner))].filter((copy) => copy !== owner);
        const finish = async () => {
          const entries = new Map<string, DecodedDraftJournal & { raw: string }>();
          for (const key of keys) {
            const text = storage!.getItem(key);
            if (text === null) continue;
            const entry = decodeDraftJournal(text);
            if (
              entry.draft.lifetime === input.lifetime &&
              retiredDraft(entry.draft, retirements, entry.seedReceipt)
            )
              removeSettledJournal(key, text);
            else entries.set(key, { ...entry, raw: text });
          }
          const handled = recoverArrivals(entries);
          for (const [key, entry] of entries) if (!handled.has(key)) recover(key, entry);
          if (blocked || recoveredRenumber !== undefined) return;
          recoveredRenumber = savedRenumbers().find((move) => `${prefix}${move.owner}` === owner);
          if (recoveredRenumber === undefined) return;
          try {
            await finishRecoveredRenumber();
          } catch (cause) {
            fail(cause);
          }
        };
        // Hold the original lock and any copied journal's lock through cleanup.
        const recoverGroup = copyOwners.reduceRight(
          (next, copy) => () => claimRecovery(copy, next),
          finish,
        );
        await recoverGroup();
      });
    }
    const unclaimedMove = savedRenumbers()[0];
    if (recoveredRenumber === undefined && unclaimedMove !== undefined) {
      recoveredRenumber = unclaimedMove;
      if (!blocked) error = draftConflict;
      blocked = true;
    }
    const transferRebases = [...pendingRebases];
    for (const step of pendingRebases) {
      try {
        reconcile(step.before, step.after, step.applied, true);
      } catch {
        // Every edit is still judged below against the game as it stands.
      }
    }
    pendingRebases.length = 0;
    // A newer recovery journal may carry this page's accepted room image.
    // Check the final recovered draft, after its receipt supersedes storage.
    for (const draft of Object.values(drafts)) {
      const move = draft.renumber;
      if (move?.applied && move.commit === recoveredRenumber?.commit) continue;
      if (
        move !== undefined &&
        !savedCommits.has(move.commit) &&
        move.before === input.currentImage?.() &&
        move.after === draft.baseImage &&
        (draft.key !== "world" || move.worldBefore !== undefined)
      ) {
        // The refused move never reached the game, so its part is the one `baseImage` names.
        const { basePart: _moved, ...returned } = draft;
        drafts[draft.key] = {
          ...returned,
          baseImage: move.before,
          content: move.worldBefore ?? draft.content,
        };
      } else if (moving(draft)) inspectBase(draft);
      else judge(draft);
    }
    const clearProvisionalSeed = () => {
      for (const key of seedReceipts.keys()) {
        if (localKeys.has(key) || destinationKeys.has(key)) continue;
        delete drafts[key];
        held.delete(key);
        pending.delete(key);
        storage?.removeItem(journalKey(key));
      }
    };
    if (input.transferFrom !== undefined) {
      const transferred = await input.transferFrom.snapshotForTransfer();
      if (disposed) {
        input.transferFrom.dispose();
        settledReady = true;
        return;
      }
      // Drain rebases that arrived while awaiting snapshotForTransfer(): local drafts
      // were already rebased synchronously in rebase(), whereas transferred entries still
      // carry pre-await base images.
      if (pendingRebases.length > 0) {
        transferRebases.push(...pendingRebases);
        pendingRebases.length = 0;
      }
      const rebasedEntries = transferred.entries.map((entry) => {
        let baseImage = entry.baseImage;
        let basePart = entry.basePart;
        let content = entry.content;
        for (const step of transferRebases) {
          if (baseImage !== step.before.documentId) continue;
          if (basePart === undefined) basePart = partBaseOf(step.before.read(entry.key));
          baseImage = step.after.documentId;
          if (entry.key !== "world") continue;
          const merged = rebaseWorldDraft(step.before.world, step.after.world, content);
          // A world edit merged with the game's change now stands on that game.
          if (!sameProjectContent(merged, content)) basePart = partBaseOf(step.after.world);
          content = merged;
        }
        return { ...entry, baseImage, basePart, content };
      });
      const staleTransfer = transferred.blocked || !rebasedEntries.every(carries);
      if (staleTransfer || rebasedEntries.length === 0) {
        clearProvisionalSeed();
        input.transferFrom.dispose();
      } else {
        const sample = sampleRetirements(snapshot.head);
        const foreign = new Set(
          [...sample.journals.values()]
            .filter(
              (entry) => !ownsJournal(entry.key, entry) && !retiredDraft(entry, sample.retirements),
            )
            .map((entry) => entry.key),
        );
        const conflict = rebasedEntries.some(
          (entry) =>
            Object.hasOwn(receipts, entry.key) ||
            destinationKeys.has(entry.key) ||
            foreign.has(entry.key) ||
            (Object.hasOwn(drafts, entry.key) &&
              !localKeys.has(entry.key) &&
              !seedReceipts.has(entry.key)),
        );
        if (conflict) {
          clearProvisionalSeed();
          blocked = true;
          error = "A draft changed in another tab. Download your unsaved edits, then reopen.";
          input.transferFrom.dispose();
        } else {
          const copied: Pick<
            TransferredPartDraftEntry,
            "key" | "draftReceipt" | "storedReceipt"
          >[] = [];
          for (const entry of rebasedEntries) {
            if (!localKeys.has(entry.key) && !seedReceipts.has(entry.key)) {
              const draft = carried(entry);
              seedReceipts.set(entry.key, `seed/${draft.receipt}`);
              if (renumber !== undefined) creatorVersions.set(entry.key, entry.editVersion);
              pending.add(entry.key);
              writeRecoveryCopy(draft);
            } else if (localKeys.has(entry.key)) {
              const unseeded = unseededLocalBefore.get(entry.key);
              if (unseeded !== undefined) {
                unseeded.content =
                  entry.content instanceof Uint8Array ? entry.content.slice() : entry.content;
                unseededLocalBefore.delete(entry.key);
              }
            }
            copied.push({
              key: entry.key,
              draftReceipt: entry.draftReceipt,
              storedReceipt: entry.storedReceipt,
            });
          }
          // A store that was still opening has edits, and nothing taken back: Undo waits for it.
          if (!seededHistory) past.unshift(...received(transferred.past));
          pendingRetirement = { previous: input.transferFrom, entries: copied };
        }
      }
    }
    settledReady = true;
    notify();
    if ((pending.size || pendingRetirement !== undefined) && !blocked && !disposed) scheduleFlush();
  });
  async function persist(key: string): Promise<void> {
    checkWriter();
    const draft = drafts[key]!;
    const provisional = provisionalTransfer(key);
    const path = journalKey(key);
    const own = journalPart(path, storage?.getItem(path) ?? null);
    const recovered = recoveredJournals[key] ?? [];
    const superseded = [
      ...recovered,
      ...(own === undefined ? [] : [{ key: own.path, raw: own.raw }]),
    ];
    const recoveredPaths = new Set(recovered.map(({ key }) => key));
    const receipt = receipts[key] ?? null;
    writing.set(key, draft.receipt);
    await updateBodyRecords(
      manifest,
      (raw) => ({
        reads: [`${manifest}/${key}`],
        complete(records) {
          checkWriter();
          const previous = readDraft(records.get(`${manifest}/${key}`));
          const { journals, retirements } = sampleRetirements(raw, key, recoveredPaths);
          if (provisional && retiredDraft(draft, retirements, provisional))
            throw new PartDraftConflict(draftConflict);
          if (
            provisional ||
            key === draft.renumber?.from ||
            key === draft.renumber?.to ||
            pendingRetirement?.entries.some((entry) => entry.key === key)
          ) {
            for (const entry of journals.values())
              if (
                entry.key === key &&
                (provisional || !entry.seedReceipt) &&
                !ownsJournal(key, entry) &&
                !matchesReceipt(entry.receipt, draft.receipt, previous) &&
                !retiredDraft(entry, retirements)
              )
                throw new PartDraftConflict(draftConflict);
          }
          if (
            (previous?.receipt ?? null) !== receipt &&
            !followsDiscard(key, receipt, previous, retirements)
          )
            throw new PartDraftConflict(
              "This part changed in another tab. Download your unsaved edits, then reopen.",
            );
          const keys = [...new Set([...readKeys(raw), key])].sort();
          // A refused journal replacement can leave an older recovery copy,
          // including a copy still held under the previous editor's key.
          for (const { key: path, raw } of superseded) {
            const entry = journals.get(path);
            if (entry?.raw === raw && entry.receipt !== draft.receipt)
              retirements.receipts.add(entry.receipt);
          }
          for (const entry of journals.values()) {
            if (entry.key !== key) continue;
            if (entry.seedReceipt && !provisional) retireJournalEntry(entry, retirements);
            else if (entry.receipt === previous?.receipt || entry.receipt === previous?.parent)
              retirements.receipts.add(entry.receipt);
          }
          return {
            result: undefined,
            puts: [
              partDraftManifest(manifest, keys, retirements),
              { ...draft, projectId: `${manifest}/${key}` },
            ],
          };
        },
      }),
      historyLifetimeGuard(input.projectId, input.lifetime),
    ).finally(() => writing.delete(key));
    if (disposed) return;
    receipts[key] = draft.receipt;
    if (drafts[key] === draft) {
      seedReceipts.delete(key);
      pending.delete(key);
    } else {
      // Rebase a newer local edit on the acknowledged receipt before crash recovery.
      drafts[key] = { ...drafts[key]!, parent: draft.receipt };
      writeRecoveryCopy(drafts[key]!);
    }
    detachRecoveredJournals(key);
    await retireJournals(superseded);
  }
  async function retirePending(): Promise<void> {
    if (pendingRetirement === undefined) return;
    const currentRetirement = pendingRetirement;
    if (currentRetirement.entries.some((entry) => !Object.hasOwn(receipts, entry.key))) return;
    await currentRetirement.previous.retire(currentRetirement.entries);
    if (pendingRetirement === currentRetirement) pendingRetirement = undefined;
    currentRetirement.previous.dispose();
  }
  /** The editor shows a failed save while `error` has text, and a browser's own error may have none. */
  function fail(cause: unknown): unknown {
    // Leaving Create would discard the edit, so the advice leads to a new tab and back.
    const refusal =
      cause instanceof StorageFullError
        ? new StorageFullError(
            "Your browser has no space left. Open this site in a new tab and remove a game you are done with. Then press Retry here.",
          )
        : cause;
    error = (refusal instanceof Error && refusal.message) || String(refusal);
    refused = refusal instanceof PartDraftConflict;
    return refusal;
  }
  function flush(): Promise<void> {
    clearTimeout(timer);
    const result = tail.then(async () => {
      await ready;
      busy = true;
      notify();
      try {
        if (blocked) throw new Error(error);
        if (recoveredRenumber !== undefined) {
          await claimRecovery(`${prefix}${recoveredRenumber.owner}`, finishRecoveredRenumber);
          if (recoveredRenumber !== undefined)
            throw new PartDraftConflict(
              "A draft changed in another tab. Download your unsaved edits, then reopen.",
            );
        }
        while (pending.size && !disposed) await persist([...pending][0]!);
        await retirePending();
        error = "";
        refused = false;
      } catch (cause) {
        throw fail(cause);
      } finally {
        busy = false;
        notify();
      }
    });
    tail = result.catch(() => {});
    return result;
  }
  function scheduleFlush(): void {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void flush().catch(() => {});
    }, input.delay ?? 250);
  }
  function projectedRecovery(): RenumberReceipt | undefined {
    const recovery = recoveredRenumber;
    if (recovery === undefined) return undefined;
    const source = drafts[recovery.from]?.renumber;
    const destination = drafts[recovery.to];
    if (
      source?.commit === recovery.commit &&
      !source.applied &&
      (destination === undefined ||
        (destination.renumber?.commit === recovery.commit && destination.renumber.applied))
    )
      return recovery;
  }
  function waitingEdit(key: string): string {
    return `Choose which ${documentLabel(key)} to keep first. This change was not made.`;
  }
  function stagedBase(
    key: string,
    previous: PartDraft | undefined,
    baseImage: string | undefined,
    creatorEdit: boolean,
  ): PartBase | undefined {
    if (previous === undefined) return partBaseOf(readPart(key));
    // A row from before the field existed was typed over the part of the game it names.
    const typedOverThisGame =
      previous.basePart === undefined &&
      previous.baseImage !== undefined &&
      previous.baseImage === baseImage;
    // New typing over an edit the game already holds starts from the game as it stands.
    if (typedOverThisGame || (creatorEdit && samePartContent(key, previous.content, readPart(key))))
      return partBaseOf(readPart(key));
    return previous.basePart;
  }
  function stage(
    changes: readonly ProjectChange[],
    creatorEdit = false,
    worldBefore?: string | null,
    bases?: ReadonlyMap<string, PartBase | undefined>,
  ): void {
    checkWriter();
    for (const { key } of changes) {
      checkProjectDocumentKey(key);
      if (creatorEdit && heldAs(key) === "waiting") throw new Error(waitingEdit(key));
    }
    if (creatorEdit) creatorEditVersion++;
    const operation = creatorEdit && changes.length > 1 ? changes.map(({ key }) => key) : undefined;
    for (const { key, content } of changes) {
      if (creatorEdit) creatorVersions.set(key, creatorEditVersion);
      // A removed edit holds nothing of the creator's, so new typing starts from the game.
      const previous = creatorEdit && heldAs(key) === "removed" ? undefined : drafts[key];
      const marker = drafts[key]?.renumber;
      const recoveryMarker =
        marker !== undefined &&
        marker.commit === recoveredRenumber?.commit &&
        (!marker.applied || (key === recoveredRenumber.from && !creatorEdit))
          ? marker
          : undefined;
      const conflict =
        blocked && (key === arriving?.from || key === arriving?.to) ? arriving : undefined;
      const parent =
        key === conflict?.from
          ? conflict.sourceParent
          : key === conflict?.to
            ? conflict.parent
            : (receipts[key] ?? null);
      const baseImage = input.currentImage?.();
      const basePart = bases?.has(key)
        ? bases.get(key)
        : stagedBase(key, previous, baseImage, creatorEdit);
      const applied = renumber !== undefined && (creatorVersions.get(key) ?? 0) <= renumber.version;
      const worldBase =
        key === "world" &&
        typeof content === "string" &&
        !applied &&
        renumber !== undefined &&
        baseImage === renumber.operation.before
          ? (input.read("world") ?? null)
          : undefined;
      const draft: PartDraft = {
        projectId: `${manifest}/${key}`,
        format: "monotio.agi.part-draft",
        version: 1,
        key,
        lifetime: input.lifetime,
        receipt: crypto.randomUUID(),
        parent,
        baseImage,
        ...(basePart === undefined ? {} : { basePart }),
        editVersion: creatorEdit
          ? Math.min(Number.MAX_SAFE_INTEGER, (previous?.editVersion ?? 0) + 1)
          : previous?.editVersion,
        operation:
          operation === undefined
            ? previous?.operation
            : [...new Set([...(previous?.operation ?? []), ...operation])],
        ...(renumber === undefined
          ? { renumber: recoveryMarker }
          : {
              renumber: {
                ...renumber.operation,
                owner: client,
                applied,
                ...(typeof worldBase === "string" || worldBase === null ? { worldBase } : {}),
                ...(key === "world" && worldBefore !== undefined ? { worldBefore } : {}),
              },
            }),
        content: content instanceof Uint8Array ? content.slice() : content,
      };
      drafts[key] = draft;
      if (creatorEdit) held.delete(key);
      if (creatorEdit || !provisionalTransfer(key)) localKeys.add(key);
      pending.add(key);
      try {
        storage?.setItem(journalKey(key), encode(draft));
        if (conflict !== undefined) {
          // The replacement carries the same move parents and receipt.
          void retireJournals(detachRecoveredJournals(key)).catch(() => {
            error = "Browser storage could not retire a recovery copy. Reopen this project.";
          });
        }
      } catch {
        error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
      }
    }
    scheduleFlush();
  }
  function record(changes: readonly ProjectChange[], typed = false): void {
    if (changes.length === 0) return;
    const recovery = projectedRecovery();
    const edits =
      recovery === undefined || changes.some(({ key }) => key === recovery.from)
        ? changes
        : changes.map((change) =>
            change.key === recovery.to ? { ...change, key: recovery.from } : change,
          );
    const inherited =
      !settledReady && input.transferFrom !== undefined && !input.transferFrom.isBlocked()
        ? new Map(input.transferFrom.changes().map((change) => [change.key, change.content]))
        : undefined;
    const before = edits.map(({ key }) => {
      if (Object.hasOwn(drafts, key) && held.get(key) !== "removed")
        return { key, content: drafts[key]!.content };
      if (inherited?.has(key)) {
        const content = inherited.get(key)!;
        return { key, content: content instanceof Uint8Array ? content.slice() : content };
      }
      const entry: { key: string; content: ProjectContent | null } = {
        key,
        content: input.read(key) ?? null,
      };
      if (!settledReady && input.transferFrom !== undefined && !unseededLocalBefore.has(key))
        unseededLocalBefore.set(key, entry);
      return entry;
    });
    const { key, content } = edits[0]!;
    let keystroke: typeof typing;
    if (typed && edits.length === 1 && typeof content === "string") {
      const old = String(before[0]!.content ?? "");
      // Enter starts a step for its new line, 0 here: the words that follow it join.
      const entered = lineCount(content) > lineCount(old);
      const line = entered ? 0 : lineCount(content.slice(0, changeEnd(old, content)));
      keystroke = { key, line, at: performance.now() };
    }
    const merge =
      typing !== undefined &&
      keystroke !== undefined &&
      keystroke.key === typing.key &&
      keystroke.line > 0 &&
      (typing.line === 0 || keystroke.line === typing.line) &&
      keystroke.at - typing.at < TYPING_PAUSE_MS &&
      future.length === 0;
    stage(edits, true);
    const after = edits.map(({ key }) => ({ key, content: drafts[key]!.content }));
    if (merge && past.length) Object.assign(past.at(-1)!, { after, version: creatorEditVersion });
    else past.push({ before, after, version: creatorEditVersion, place });
    typing = keystroke;
    future.length = 0;
    notify();
  }
  async function finishRecoveredRenumber(): Promise<void> {
    const operation = recoveredRenumber!;
    const source = drafts[operation.from];
    const sourceReceipt = source?.renumber;
    const move = sourceReceipt?.commit === operation.commit ? operation : undefined;
    const image = input.currentImage?.();
    // Once the game has been saved again after the move, no page stands on the move's own game
    // any more. The move is then finished with each edit judged against its own part: the
    // moved edit lands at its new number with that part unknown, and the others keep theirs.
    // A page whose saved History has not reached the move is behind it, and is no such page.
    const savedSince =
      savedCommits.has(operation.commit) && input.savedHistory?.cursor !== operation.commit;
    // Until then, a stale tab must leave the saved move available to the matching game.
    const edits = Object.values(drafts);
    for (const { renumber, baseImage } of edits) {
      if (renumber?.commit !== operation.commit || renumber.applied || baseImage === image)
        continue;
      if (!savedSince && (baseImage !== operation.before || image !== operation.after))
        throw new PartDraftConflict(
          "The game changed in another tab. Download your unsaved edits, then reopen.",
        );
    }
    // Let the same receipt checks and move transaction handle reopening and live cleanup.
    for (const draft of edits) {
      if (draft.renumber?.commit === operation.commit) {
        if (draft.renumber.applied) continue;
        if (draft.baseImage === operation.before && image === operation.after) {
          // The edit lands on the moved game, whose part it now stands on.
          const { basePart: _moved, ...landed } = draft;
          if (draft.key === move?.from) drafts[draft.key] = { ...landed, baseImage: image };
          else {
            const content = contentAfterMove(draft, input.read("world"));
            if (content === undefined)
              throw new PartDraftConflict(
                "The game changed in another tab. Download your unsaved edits, then reopen.",
              );
            drafts[draft.key] = {
              ...landed,
              content,
              receipt: crypto.randomUUID(),
              parent: receipts[draft.key] ?? null,
              baseImage: image,
            };
            pending.add(draft.key);
          }
        }
      }
      if (!creatorVersions.has(draft.key)) {
        creatorEditVersion ||= 1;
        creatorVersions.set(draft.key, creatorEditVersion);
      }
    }
    // Make each new base durable before cleanup consumes the History receipt.
    // If the journal is full, wait for a receipt-checked IndexedDB write.
    for (const key of pending) {
      const draft = drafts[key]!;
      const marker = draft.renumber;
      if (key === move?.from || marker?.commit !== operation.commit || marker.applied) continue;
      if (storage !== undefined) {
        try {
          storage.setItem(journalKey(key), encode(draft));
          continue;
        } catch {
          // A failed fallback leaves the move and pending edit available for Retry.
        }
      }
      await persist(key);
    }
    await clear(0, move, operation);
    recoveredRenumber = undefined;
  }
  /** Edits the game does not hold. Undo steps over one that waits for a choice. */
  function unsaved(): PartDraft[] {
    return shown().filter(({ key, content }) => !samePartContent(key, content, readPart(key)));
  }
  /**
   * What Undo takes back when an edit has no single steps, as after a reopen: the whole edit of
   * the part on the screen, else of another part. Parts edited together go together.
   */
  function reopenedEdit(part: string | undefined): DraftEdit | undefined {
    if (blocked || recoveredRenumber !== undefined) throw new Error(error);
    const edits = unsaved();
    const { key } = edits.find((draft) => draft.key === part) ?? edits.at(-1) ?? {};
    if (key === undefined) return undefined;
    const together = mergeDraftOperations(edits.map(({ operation }) => operation ?? [])).find(
      (keys) => keys.includes(key),
    ) ?? [key];
    const after = edits.filter((draft) => together.includes(draft.key));
    return {
      before: after.map(({ key }) => ({ key, content: readPart(key) ?? null })),
      after: after.map(({ key, content }) => ({ key, content })),
      version: 0,
      place: opened,
    };
  }
  const lastDiscard = () => past.findLastIndex((step) => step.discarded);
  /**
   * Discard the unsaved edits up to `through` as one step, which Undo brings back. False, with the
   * edits left as they are, while Undo could not: another tab's edit or a number change is unsettled.
   */
  async function discard(
    through = creatorEditVersion,
    again: Partial<DraftEdit> = {},
  ): Promise<boolean> {
    await ready;
    if (blocked || (renumber ?? recoveredRenumber) !== undefined) return false;
    await clear(through, undefined, undefined, undefined, again);
    return true;
  }
  /** Remove `key` from one saved draft snapshot, keeping every other part intact. */
  function withoutPart(was: EditsOnVersion, key: string): EditsOnVersion {
    const kept = was.drafts.filter((edit) => edit.key !== key);
    if (kept.length === was.drafts.length) return was;
    const nextHeld = new Map(was.held);
    const nextCombined = new Map(was.combined);
    const nextOverlapped = new Set(was.overlapped);
    nextHeld.delete(key);
    nextCombined.delete(key);
    nextOverlapped.delete(key);
    return { drafts: kept, held: nextHeld, combined: nextCombined, overlapped: nextOverlapped };
  }
  /** Steps let go of a part whose edit waits or was chosen. */
  function letGo(key: string, all = false): void {
    const reaching = past.flatMap((step) => {
      if (!all && step.place?.version !== place?.version) return [step];
      const before = step.before.filter((change) => change.key !== key);
      const after = step.after.filter((change) => change.key !== key);
      let { discarded } = step;
      if (discarded) {
        const next = withoutPart(discarded, key);
        const keptLeft = new Map(
          [...discarded.left].map(([version, was]) => [version, withoutPart(was, key)]),
        );
        discarded = next.drafts.length ? { ...next, left: keptLeft } : undefined;
      }
      return before.length || after.length || discarded
        ? [{ ...step, before, after, discarded }]
        : [];
    });
    past.splice(0, past.length, ...reaching);
  }
  /** An edit waits, so Undo is about that edit, also when it can only say what is in the way. */
  function editWaits(): boolean {
    return past.length > 0 || blocked || recoveredRenumber !== undefined || unsaved().length > 0;
  }
  /**
   * What Undo or Redo steps over next. The latest step goes first, whoever made it: an edit
   * that stands on the version the game holds is later than that version.
   */
  function next(direction: "undo" | "redo"): "edit" | "version" | undefined {
    const stuck = blocked || recoveredRenumber !== undefined;
    const waits = editWaits();
    const last = past.length > 0 ? past.at(-1)!.place : opened;
    if (direction === "undo")
      return stuck || (waits && last?.version === place?.version) ? "edit" : "version";
    const step = future.at(-1);
    if (step && (step.place?.version === place?.version || place?.next === undefined))
      return "edit";
    // An edit made here, with a version ahead, goes on from here and leaves that version behind.
    const left = place?.next === undefined || (waits && last?.next === place.next);
    return stuck || left ? undefined : "version";
  }
  function clear(
    appliedThrough?: number,
    requestedMove?: DraftMove,
    recovering?: RenumberReceipt,
    appliedKeys?: readonly string[],
    asStep?: Partial<DraftEdit>,
  ): Promise<void> {
    const redoing = asStep?.discarded;
    const explicitDiscard = appliedThrough === undefined || asStep !== undefined;
    const expectedEditVersion = appliedThrough ?? creatorEditVersion;
    const later = (key: string) => (creatorVersions.get(key) ?? 0) > expectedEditVersion;
    const applied = appliedKeys === undefined ? undefined : new Set(appliedKeys);
    // Discard takes every edit. Redo of a Discard takes only what that step discarded. An Update
    // takes the parts it applied and the edits with nothing of the creator's in them; a waiting
    // edit leaves only as one of the applied parts.
    const consumes = (key: string) =>
      redoing !== undefined
        ? redoing.drafts.some((draft) => draft.key === key)
        : explicitDiscard ||
          (applied === undefined
            ? heldAs(key) !== "waiting"
            : applied.has(key) || heldAs(key) === "removed");
    typing = undefined;
    clearTimeout(timer);
    let unjournaledSource: string | undefined;
    const clearDrafts = async () => {
      checkWriter();
      if (requestedMove !== undefined) {
        checkProjectDocumentKey(requestedMove.from);
        checkProjectDocumentKey(requestedMove.to);
      }
      const move = requestedMove?.from === requestedMove?.to ? undefined : requestedMove;
      if (move !== undefined)
        for (const key of [move.from, move.to])
          if (heldAs(key) === "waiting") throw new Error(waitingEdit(key));
      const protectedMove = move ?? recovering;
      const previousArrival = arriving;
      const discardedJournals: { key: string; raw: string }[] = [];
      const { cleared, replaced, moved } = await updateBodyRecords<{
        cleared: string[];
        replaced: Set<string>;
        moved: PartDraft | undefined;
      }>(
        manifest,
        (raw) => {
          const keys = new Set(Object.keys(drafts));
          if (move !== undefined) {
            keys.add(move.from);
            keys.add(move.to);
          }
          return {
            reads: [...keys].map((key) => `${manifest}/${key}`),
            complete(records) {
              checkWriter();
              const cleared = [...keys].filter(
                (key) =>
                  key === move?.from ||
                  (Object.hasOwn(drafts, key) && !later(key) && consumes(key)),
              );
              const checked = new Set(cleared);
              if (move !== undefined) checked.add(move.to);
              if (recovering !== undefined)
                for (const key of keys)
                  if (drafts[key]?.renumber?.commit === recovering.commit) checked.add(key);
              const { journals, retirements } = sampleRetirements(raw);
              const nextDiscarded = new Map<string, string>();
              const replaced = new Set<string>();
              for (const key of checked) {
                const previous = readDraft(records.get(`${manifest}/${key}`));
                const matches = previous?.receipt === receipts[key];
                if (!matches && (explicitDiscard || protectedMove !== undefined))
                  throw new PartDraftConflict(
                    "A draft changed in another tab. Reopen before discarding.",
                  );
                const consumed = cleared.includes(key) && (!later(key) || key === move?.from);
                if (!consumed && key !== move?.to) continue;
                // A saved Update can consume its own draft even after another tab replaces the row.
                if (!matches) replaced.add(key);
                for (const entry of journals.values()) {
                  const owned = ownsJournal(key, entry);
                  if (entry.key !== key && !owned) continue;
                  if (!matches && !owned) continue;
                  if (explicitDiscard && leftBy(entry)) continue;
                  const known =
                    owned ||
                    (entry.seedReceipt &&
                      (previous !== undefined ||
                        (drafts[key] !== undefined && !provisionalTransfer(key)))) ||
                    matchesReceipt(entry.receipt, drafts[key]?.receipt, previous);
                  if (!known && !retiredDraft(entry, retirements)) {
                    if (explicitDiscard || key === protectedMove?.from || key === protectedMove?.to)
                      throw new PartDraftConflict(
                        "A draft changed in another tab. Reopen before discarding.",
                      );
                    // The saved update consumes this editor's draft. The other
                    // journal stays available to its editor and to recovery.
                    continue;
                  }
                  if (!consumed) continue;
                  retireJournalEntry(entry, retirements);
                  if (owned) discardedJournals.push({ key: entry.path, raw: entry.raw });
                }
                // The other tab can publish a child journal after this sample.
                // Hold its parent receipt even when no journal mentions it yet.
                if (matches && previous !== undefined && key !== move?.from && key !== move?.to)
                  nextDiscarded.set(key, previous.receipt);
              }
              // Discard takes the edits of closed tabs too: no page can save them any more.
              if (explicitDiscard)
                for (const entry of journals.values()) {
                  if (!leftBy(entry)) continue;
                  retireJournalEntry(entry, retirements);
                  discardedJournals.push({ key: entry.path, raw: entry.raw });
                }
              if (nextDiscarded.size > 0) {
                for (const entry of journals.values()) {
                  const previous = retirements.discarded.get(entry.key);
                  if (previous === entry.receipt) retirements.receipts.add(entry.receipt);
                  if (
                    previous !== undefined &&
                    previous === entry.parent &&
                    !nextDiscarded.has(entry.key)
                  )
                    nextDiscarded.set(entry.key, previous);
                }
                retirements.discarded.clear();
                for (const [key, receipt] of nextDiscarded) retirements.discarded.set(key, receipt);
              }
              const source = move !== undefined && later(move.from) ? drafts[move.from] : undefined;
              if (source !== undefined && move !== undefined && later(move.to))
                throw new Error(moveConflictError);
              const moved =
                source !== undefined && move !== undefined
                  ? relocate(source, move.to, null)
                  : undefined;
              if (move !== undefined && !later(move.to))
                arriving = {
                  ...move,
                  owner: recovering?.owner ?? client,
                  sourceParent: receipts[move.from] ?? null,
                  parent: receipts[move.to] ?? null,
                  receipt: moved?.receipt ?? null,
                };
              const deletes = cleared.filter((key) => !replaced.has(key));
              const remaining = readKeys(raw).filter((key) => !deletes.includes(key));
              if (moved !== undefined) remaining.push(moved.key);
              for (const key of deletes) {
                const parent = receipts[key] ?? null;
                const destination =
                  key === move?.from && !later(move.to)
                    ? {
                        key: move.to,
                        receipt: moved?.receipt ?? null,
                        parent: receipts[move.to] ?? null,
                      }
                    : undefined;
                deleting.set(key, {
                  parent,
                  version: expectedEditVersion,
                  ...(destination && { move: destination }),
                });
              }
              // If the move already has a pending edit, its journal must also
              // recognize the new key when the transaction commits during close.
              if (source !== undefined && pending.has(source.key)) {
                try {
                  storage?.setItem(journalKey(source.key), encode(source));
                } catch (cause) {
                  unjournaledSource = source.key;
                  throw cause;
                }
              }
              if (!cleared.length) return { result: { cleared, replaced, moved } };
              return {
                result: { cleared, replaced, moved },
                deletes: deletes.map((key) => `${manifest}/${key}`),
                puts: [
                  partDraftManifest(manifest, remaining.sort(), retirements),
                  ...(moved === undefined ? [] : [moved]),
                ],
              };
            },
          };
        },
        historyLifetimeGuard(input.projectId, input.lifetime),
      )
        .catch((cause: unknown) => {
          arriving = previousArrival;
          throw cause;
        })
        .finally(() => deleting.clear());
      if (disposed) {
        if (move !== undefined && later(move.from) && later(move.to))
          throw new Error(moveConflictError);
        return;
      }
      if (moved !== undefined) receipts[moved.key] = moved.receipt;
      const movedSource = move === undefined ? undefined : drafts[move.from];
      const sourceVersion = move === undefined ? 0 : (creatorVersions.get(move.from) ?? 0);
      const moveConflict = move !== undefined && later(move.from) && later(move.to);
      const retiredJournals = discardedJournals;
      if (!moveConflict) {
        arriving = undefined;
        const destination = move && drafts[move.to];
        if (destination && pending.has(destination.key) && !cleared.includes(destination.key))
          writeRecoveryCopy(destination);
      }
      const late = past.filter((step) => step.version > expectedEditVersion);
      const discarded =
        redoing ?? (asStep ? { ...editsBefore(late), left: new Map(left) } : undefined);
      for (const key of cleared) {
        const latest = drafts[key];
        // Typing after the sample keeps its original parent and the normal write conflict check.
        if (replaced.has(key) && latest !== undefined && later(key)) continue;
        if (key !== moved?.key) delete receipts[key];
        if (moveConflict && (key === move.from || key === move.to)) continue;
        if (latest !== undefined && later(key) && key !== move?.from) {
          const draft = { ...latest, parent: receipts[key] ?? null };
          drafts[key] = draft;
          if (!writeRecoveryCopy(draft)) continue;
        } else {
          delete drafts[key];
          held.delete(key);
          overlapped.delete(key);
          creatorVersions.delete(key);
          pending.delete(key);
        }
        retiredJournals.push(...detachRecoveredJournals(key));
      }
      if (moveConflict) {
        blocked = true;
        error = moveConflictError;
        notify();
        throw new Error(error);
      }
      if (move !== undefined) {
        if (movedSource !== undefined && sourceVersion > expectedEditVersion) {
          const latest = relocate(movedSource, move.to, moved?.receipt ?? null);
          drafts[move.to] = latest;
          creatorVersions.set(move.to, sourceVersion);
          if (latest.receipt !== moved?.receipt) {
            pending.add(move.to);
            try {
              storage?.setItem(journalKey(move.to), encode(latest));
            } catch {
              error =
                "Browser storage could not keep a recovery copy. Retry saving before closing.";
              retainJournal(move.to, journalKey(move.from));
            }
          }
        }
        if (!recoveredJournals[move.to]?.some(({ key }) => key === journalKey(move.from)))
          retireOwnJournal(move.from, movedSource?.receipt);
      }
      // An edit that waits for a choice is no part of an Update, so its steps stay as well.
      const waits = ({ key }: { key: string }) => heldAs(key) === "waiting";
      if (asStep !== undefined) {
        const version = expectedEditVersion;
        const step = { place, ...asStep, before: [], after: [], version, discarded };
        past.splice(past.length - late.length, 0, step);
        // Done again by Redo, it leaves the steps that came after it.
        future.length = future.at(-1) === asStep ? future.length - 1 : 0;
      }
      for (const [version, was] of left)
        left.set(version, { ...was, drafts: was.drafts.filter(waits) });
      // A Discard can be undone after a later Update or number change too, so it stays with the steps before it.
      const kept = explicitDiscard ? -1 : lastDiscard();
      for (const history of asStep ? [] : [past, future]) {
        const remaining = history.flatMap((edit, index) => {
          if (edit.version > expectedEditVersion || (history === past && index <= kept))
            return [edit];
          const [before, after] = [edit.before.filter(waits), edit.after.filter(waits)];
          return before.length || after.length ? [{ ...edit, before, after }] : [];
        });
        if (move !== undefined) {
          // Steps through the last Discard belong to the version before the number change.
          const afterDiscard = history === past ? remaining.slice(kept + 1) : remaining;
          const beforeMove =
            !recovering && history === past
              ? afterDiscard.flatMap((edit) => edit.before).find((entry) => entry.key === move.from)
              : undefined;
          const committed = beforeMove === undefined ? undefined : input.read(move.to);
          if (committed !== undefined) Object.assign(beforeMove!, { content: committed });
          for (const edit of afterDiscard) {
            for (const entry of [...edit.before, ...edit.after])
              if (entry.key === move.from) Object.assign(entry, { key: move.to });
          }
        }
        history.splice(0, history.length, ...remaining);
      }
      if (move !== undefined && renumber?.operation.from === move.from) renumber = undefined;
      if (move !== undefined) landed = undefined;
      if (explicitDiscard) leftovers.length = 0;
      if (expectedEditVersion === creatorEditVersion) {
        error = "";
        blocked = false;
        refused = false;
        if (recovering === undefined) recoveredRenumber = undefined;
      }
      if (pendingRetirement !== undefined) {
        const { previous, entries } = pendingRetirement;
        const retained = entries.filter((entry) => Object.hasOwn(drafts, entry.key));
        pendingRetirement = retained.length ? { previous, entries: retained } : undefined;
        if (!retained.length) previous.dispose();
      }
      if (pending.size && !blocked && !disposed) scheduleFlush();
      notify();
      await retireJournals(retiredJournals);
    };
    if (recovering !== undefined) {
      return clearDrafts().catch(async (cause: unknown) => {
        if (unjournaledSource === undefined) throw cause;
        // The move metadata did not fit. Make the source durable, then recheck both parents.
        await persist(unjournaledSource);
        await clearDrafts();
      });
    }
    const result = tail.then(async () => {
      await ready;
      await clearDrafts();
    });
    // Refused, it leaves the edits as they were, and those not stored yet still have to be.
    tail = result.catch(() => {
      if (!disposed && pending.size > 0) scheduleFlush();
    });
    return result;
  }
  const shown = () => Object.values(drafts).filter(({ key }) => !held.has(key));
  /**
   * Bring the edits onto a changed game. Each edit is judged against its own part. Without a
   * reader for the game's parts, and inside a number change, the edits follow as a whole.
   */
  function reconcile(
    before: GameStep,
    after: GameStep,
    applied?: readonly string[],
    queued = false,
    follows = input.place === undefined ? past : [],
  ): void {
    const all = Object.values(drafts).filter(
      (draft) => !queued || draft.baseImage === before.documentId,
    );
    const typedOver = (draft: PartDraft) =>
      draft.baseImage === undefined || draft.baseImage === before.documentId;
    // While a number change is under way its edits move together or stay together.
    const whole = renumber !== undefined;
    if (whole && all.some((draft) => !held.has(draft.key) && !typedOver(draft))) return;
    if (
      renumber?.operation.before === before.documentId &&
      renumber.operation.after === after.documentId
    ) {
      const key = renumber.operation.to;
      landed = { key, base: partBaseOf(after.read(key)) };
    }
    const changes: ProjectChange[] = [];
    const bases = new Map<string, PartBase | undefined>();
    const taken = new Set(applied);
    // A combination can be set apart only while the game holds the change it was made with.
    const earlier = new Map<string, { mine: string; base: PartBase }>();
    for (const key of [...combined.keys()]) {
      const mark = combinedAt(key);
      if (mark !== undefined) earlier.set(key, mark);
      if (!samePartContent(key, before.read(key) ?? null, after.read(key))) combined.delete(key);
    }
    /**
     * An Undo step holds whole parts. One made while the change was on its way `follows` it and
     * takes the change to its parts along, so it brings back no part without it. One that cannot,
     * or that the change made as well, is left out, with those before it: the order stays.
     */
    const carrySteps = () => {
      const names = whole || queued;
      const onGame = (side: readonly ProjectChange[]) => {
        const carried = side.flatMap((change) => {
          const { key, content } = change;
          const [typed, game] = [before.read(key), after.read(key)];
          if (key !== "world" && (names || taken.has(key) || samePartContent(key, typed, game)))
            return [change];
          if (samePartContent(key, content, typed)) return [{ key, content: game ?? null }];
          if (!partHasEditor(key))
            return [
              { key, content: mergeDocumentDraft(key, { content: typed }, game, content).content },
            ];
          const text =
            TEXT_PART.test(key) &&
            [typed, game, content].every((part) => typeof part === "string") &&
            held.get(key) !== "waiting"
              ? mergeText(typed as string, game as string, content as string)
              : undefined;
          return text === undefined ? [] : [{ key, content: text }];
        });
        return carried.length === side.length ? carried : undefined;
      };
      const carried = follows.map((step) => {
        const [before, after] = [onGame(step.before), onGame(step.after)];
        const idle = after?.every(
          ({ key, content }, at) => before && samePartContent(key, content, before[at]!.content),
        );
        return before && after && !idle ? { ...step, before, after } : undefined;
      });
      const from = follows === past ? 0 : carried.lastIndexOf(undefined) + 1;
      const kept = carried.slice(from).filter((step) => step !== undefined);
      follows.splice(0, follows.length, ...kept);
    };
    const follow = (draft: PartDraft, base: PartBase | undefined, merge = typedOver(draft)) => {
      changes.push({
        key: draft.key,
        content:
          draft.key === "world" && merge
            ? rebaseWorldDraft(before.world, after.world, draft.content)
            : draft.content,
      });
      bases.set(draft.key, base);
    };
    for (const draft of all) {
      const { key } = draft;
      if (whole || moving(draft)) {
        // The part a moving edit stands on is read again from the game it lands in.
        if (typedOver(draft) && !held.has(key)) follow(draft, undefined);
        continue;
      }
      if (draft.basePart === undefined && draft.baseImage === undefined) {
        follow(draft, undefined);
        continue;
      }
      const game = after.read(key);
      const base =
        draft.basePart !== undefined
          ? draft.basePart
          : draft.baseImage === before.documentId
            ? partBaseOf(before.read(key))
            : draft.baseImage === after.documentId
              ? partBaseOf(game)
              : undefined;
      held.delete(key);
      overlapped.delete(key);
      if (taken.has(key)) {
        // Update wrote this part from this edit. Typing that went on meanwhile stands on it.
        follow(draft, samePartContent(key, draft.content, game) ? base : partBaseOf(game));
        continue;
      }
      const verdict = judgePartDraft({ key, base, game, draft: draft.content });
      if (verdict === "hidden" || verdict === "keep") follow(draft, base);
      else if (verdict === "remove") held.set(key, "removed");
      else if (verdict === "merge") {
        // Entry by entry against the text the edit was typed over, when that text is at hand.
        const typed = before.read(key);
        const merged = mergeDocumentDraft(
          key,
          base !== undefined && base === partBaseOf(typed) ? { content: typed } : undefined,
          game,
          draft.content,
        );
        if (merged.overlap) overlapped.add(key);
        changes.push({ key, content: merged.content });
        bases.set(key, partBaseOf(game));
      } else {
        const typed = before.read(key);
        const text =
          base !== undefined && base === partBaseOf(typed)
            ? combineText(key, typed, game, draft.content, before, after)
            : undefined;
        if (text === undefined) wait(key, base);
        else {
          changes.push({ key, content: text });
          bases.set(key, partBaseOf(game));
          // A text combined once more still goes back to the creator's own first text.
          const first = earlier.get(key);
          const mark = {
            mine: first?.mine ?? (draft.content as string),
            base: first?.base ?? (base as PartBase),
            text,
          };
          // Back at the creator's own text over the game it was typed on, nothing is combined.
          if (mark.mine !== text || mark.base !== partBaseOf(game)) combined.set(key, mark);
        }
      }
    }
    if (!changes.length) {
      carrySteps();
      if (all.length) notify();
      return;
    }
    const worldDraft = drafts["world"]?.content;
    const originalWorld =
      typeof worldDraft === "string" &&
      renumber?.operation.before === before.documentId &&
      renumber.operation.after === after.documentId
        ? changes.find(({ key }) => key === "world")?.content === worldDraft
          ? null
          : worldDraft
        : undefined;
    stage(changes, false, originalWorld, bases);
    carrySteps();
    notify();
  }
  /** The unsaved edits as they stand, or `stood`, before the `late` steps. */
  function editsBefore(late: readonly DraftEdit[], stood?: EditsOnVersion): EditsOnVersion {
    const edits =
      stood?.drafts ?? Object.values(drafts).filter(({ key }) => held.get(key) !== "removed");
    const drafted = new Map(edits.map((draft) => [draft.key, draft]));
    for (const { key, content } of late.flatMap((step) => step.before).reverse())
      if (drafted.has(key)) drafted.set(key, { ...drafted.get(key)!, content });
    return {
      held: new Map(held),
      combined: new Map(combined),
      overlapped: new Set(overlapped),
      ...stood,
      drafts: settledReady ? [...drafted.values()] : [],
    };
  }
  /** The game went back a version. Its edits stand again as they stood on it, but for `late` ones. */
  function putBack(was: EditsOnVersion, late: readonly DraftEdit[]): void {
    const typed = new Set(late.flatMap(({ after }) => after.map(({ key }) => key)));
    const edits = was.drafts.filter(({ key }) => !typed.has(key));
    const bases = new Map(edits.map(({ key, basePart }) => [key, basePart]));
    stage(edits, false, undefined, bases);
    for (const { key } of edits) {
      overlapped.delete(key);
      if (was.overlapped.has(key)) overlapped.add(key);
      held.delete(key);
      if (was.held.has(key)) held.set(key, "waiting");
      const mark = was.combined.get(key);
      if (mark !== undefined) combined.set(key, mark);
      else combined.delete(key);
    }
  }
  /**
   * The game's and the creator's changes to one text, when they leave each other's lines alone.
   * `undefined` when they clash, or when the creator's text compiled and the combined one does not.
   */
  function combineText(
    key: string,
    typed: ProjectContent | undefined,
    game: ProjectContent | undefined,
    draft: ProjectContent | null,
    before: GameStep,
    after: GameStep,
  ): string | undefined {
    if (!TEXT_PART.test(key)) return undefined;
    if (typeof typed !== "string" || typeof game !== "string" || typeof draft !== "string")
      return undefined;
    const text = mergeText(typed, game, draft);
    if (text === undefined || key === "notes" || input.compiles === undefined) return text;
    // The creator's other unsaved edits count: a name the text uses may be one of them.
    const among = (step: GameStep) => (part: string) =>
      part !== key && Object.hasOwn(drafts, part) && !held.has(part)
        ? (drafts[part]!.content ?? undefined)
        : step.read(part);
    return input.compiles(key, draft, among(before)) && !input.compiles(key, text, among(after))
      ? undefined
      : text;
  }
  function transferSnapshot(): TransferredPartDraftSnapshot {
    return {
      blocked: false,
      renumber,
      editVersion: creatorEditVersion,
      entries: Object.values(drafts).map((draft) => ({
        key: draft.key,
        draftReceipt: draft.receipt,
        storedReceipt: receipts[draft.key] ?? null,
        content: draft.content instanceof Uint8Array ? draft.content.slice() : draft.content,
        baseImage: draft.baseImage,
        basePart: draft.basePart,
        renumber: draft.renumber,
        editVersion: creatorVersions.get(draft.key) ?? 0,
        recoveryVersion: draft.editVersion,
        operation: draft.operation,
      })),
      past: copySteps(past),
      future: copySteps(future),
    };
  }
  function backupJournals(): PartDraftJournalSample {
    const entries = new Map<string, string>();
    for (const key of pending) {
      const draft = drafts[key];
      if (draft !== undefined) entries.set(journalKey(key), encode(draft));
    }
    return {
      entries,
      knownReceipts: new Set([
        ...Object.values(receipts),
        ...Object.values(drafts).map(({ receipt }) => receipt),
        ...writing.values(),
      ]),
      blocked: disposed || blocked,
    };
  }
  return {
    ready,
    backupJournals,
    hasPendingRenumber() {
      return renumber !== undefined;
    },
    isReady() {
      return settledReady;
    },
    isBlocked() {
      return blocked;
    },
    synchronousTransferSnapshot(): TransferredPartDraftSnapshot | undefined {
      return !settledReady || blocked ? undefined : transferSnapshot();
    },
    async snapshotForTransfer(): Promise<TransferredPartDraftSnapshot> {
      clearTimeout(timer);
      await ready;
      await tail;
      return blocked
        ? { blocked: true, entries: [], past: [], future: [], editVersion: 0 }
        : transferSnapshot();
    },
    async retire(
      copied: readonly Pick<TransferredPartDraftEntry, "key" | "draftReceipt" | "storedReceipt">[],
    ): Promise<void> {
      clearTimeout(timer);
      await ready;
      await tail;
      if (disposed || copied.length === 0) return;
      const copiedByKey = new Map(copied.map((entry) => [entry.key, entry]));
      const retiredKeys = new Set<string>();
      await updateBodyRecords(
        manifest,
        (raw) => {
          const existingKeys = readKeys(raw);
          const keysToRead = copied
            .map((entry) => entry.key)
            .filter((key) => existingKeys.includes(key));
          return {
            reads: keysToRead.map((key) => `${manifest}/${key}`),
            complete(records) {
              const deletes: string[] = [];
              const { journals, retirements } = sampleRetirements(raw);
              for (const entry of copied) {
                const stored = readDraft(records.get(`${manifest}/${entry.key}`));
                if ((stored?.receipt ?? null) !== entry.storedReceipt) continue;
                retiredKeys.add(entry.key);
                for (const journal of journals.values()) {
                  const owned =
                    ownsJournal(entry.key, journal) &&
                    drafts[entry.key]?.receipt === entry.draftReceipt;
                  if (
                    owned ||
                    (journal.key === entry.key &&
                      matchesReceipt(journal.receipt, entry.draftReceipt, stored))
                  )
                    retireJournalEntry(journal, retirements);
                }
                if (stored) retirements.discarded.set(entry.key, stored.receipt);
                if (stored !== undefined) deletes.push(`${manifest}/${entry.key}`);
              }
              const remaining = existingKeys.filter((key) => !retiredKeys.has(key));
              const puts =
                raw !== undefined || retirements.receipts.size > 0
                  ? [partDraftManifest(manifest, remaining, retirements)]
                  : [];
              return { result: undefined, deletes, puts };
            },
          };
        },
        historyLifetimeGuard(input.projectId, input.lifetime),
      );
      if (disposed) return;
      const retiredJournals: { key: string; raw: string }[] = [];
      for (const key of retiredKeys) {
        const entry = copiedByKey.get(key)!;
        if (drafts[key]?.receipt === entry.draftReceipt) {
          delete drafts[key];
          held.delete(key);
          pending.delete(key);
          retireOwnJournal(key, entry.draftReceipt);
          retiredJournals.push(...detachRecoveredJournals(key));
        }
        if ((receipts[key] ?? null) === entry.storedReceipt) delete receipts[key];
      }
      await retireJournals(retiredJournals);
    },
    subscribe(observer: () => void) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    /** Typed text. Keys that follow each other on one line of one part are one Undo step. */
    stage(changes: readonly ProjectChange[]) {
      record(changes, true);
    },
    /** An edit that is one Undo step of its own. */
    stageTransaction(changes: readonly ProjectChange[]) {
      record(changes);
    },
    /** End the Undo step that typing adds to, as when the text loses focus. */
    endTyping(): void {
      typing = undefined;
    },
    get opened() {
      return opened;
    },
    left,
    next,
    /**
     * Take back the latest step of an edit. False only when no edit waits. When the version the
     * steps stand on is `gone` from History, their texts are too old, so the whole edit goes.
     */
    undo(part?: string, gone = false): boolean {
      if (gone) past.length = 0;
      const edit = past.at(-1) ?? reopenedEdit(part);
      if (!edit) return false;
      stage(edit.before, true);
      if (edit.discarded) {
        // The edits come back with what was known about each, such as the parts edited together.
        for (const draft of edit.discarded.drafts) drafts[draft.key] = draft;
        putBack(edit.discarded, []);
        for (const [version, was] of edit.discarded.left) left.set(version, was);
      }
      edit.version = creatorEditVersion;
      typing = undefined;
      past.pop();
      future.push(edit);
      notify();
      return true;
    },
    redo(): boolean | Promise<boolean> {
      const edit = future.at(-1);
      if (!edit) return false;
      if (edit.discarded) return discard(undefined, edit);
      // A part that waits again was chosen when this step was made, over the game as it stands.
      const chosen = edit.after.flatMap(({ key }) => (heldAs(key) === "waiting" ? [key] : []));
      for (const key of chosen) held.delete(key);
      const bases = new Map(chosen.map((key) => [key, partBaseOf(readPart(key))]));
      stage(edit.after, true, undefined, bases);
      edit.version = creatorEditVersion;
      typing = undefined;
      future.pop();
      past.push(edit);
      notify();
      return true;
    },
    /**
     * End the wait for one part. `edit` keeps the creator's edit over the game's part as it
     * stands; `game` takes the game's version as an edit, so Undo brings the creator's back.
     * Steps on this version let go of the part: they end at the game's text, never before it.
     */
    choose(key: string, version: "edit" | "game"): void {
      if (heldAs(key) !== "waiting") return;
      const mine = drafts[key]!.content;
      const game = readPart(key) ?? null;
      const kept = version === "edit" ? mine : game;
      held.delete(key);
      try {
        stage([{ key, content: kept }], true, undefined, new Map([[key, partBaseOf(game)]]));
      } catch (cause) {
        held.set(key, "waiting");
        throw cause;
      }
      letGo(key);
      future.length = 0;
      past.push({
        before: [{ key, content: version === "edit" ? game : mine }],
        after: [{ key, content: kept }],
        version: creatorEditVersion,
        place,
      });
      typing = undefined;
      notify();
    },
    /**
     * Parts among `changes` whose unsaved edit would have to wait if the game took the change:
     * the edit and the change clash and cannot be combined, or the creator still has to choose
     * between the edit and the part as it stands. Nothing is changed.
     */
    clashes(changes: readonly ProjectChange[]): readonly string[] {
      const incoming = new Map(changes.map(({ key, content }) => [key, content ?? undefined]));
      const before: GameStep = { documentId: "", world: readPart("world"), read: readPart };
      const after: GameStep = {
        documentId: "",
        world: incoming.has("world") ? incoming.get("world") : readPart("world"),
        read: (key) => (incoming.has(key) ? incoming.get(key) : readPart(key)),
      };
      return [...incoming].flatMap(([key, game]) => {
        const draft = drafts[key];
        if (draft === undefined || renumber !== undefined || moving(draft)) return [];
        if (held.get(key) === "removed") return [];
        const typed = readPart(key);
        return judgePartDraft({ key, base: partBaseOf(typed), game, draft: draft.content }) ===
          "choose" &&
          (held.has(key) ||
            combineText(key, typed, game, draft.content, before, after) === undefined)
          ? [key]
          : [];
      });
    },
    /**
     * Set a combined text apart again: the creator's own text waits beside the game's part, as
     * if the two had clashed. The game's change stays in the game.
     */
    separate(key: string): void {
      const apart = combinedAt(key);
      if (apart === undefined) return;
      stage([{ key, content: apart.mine }], false, undefined, new Map([[key, apart.base]]));
      combined.delete(key);
      // A game that went back to the text the edit was typed over leaves nothing to choose.
      if (partBaseOf(readPart(key)) !== apart.base) wait(key, apart.base);
      future.length = 0;
      typing = undefined;
      notify();
    },
    /** Other parts with unsaved edits that were made together with this part's edit. */
    editedWith(key: string): readonly string[] {
      return (drafts[key]?.operation ?? []).filter(
        (other) => other !== key && Object.hasOwn(drafts, other) && held.get(other) !== "removed",
      );
    },
    /** Other versions of unsaved edits, left by tabs that are closed. The page shows none of them. */
    leftovers(): readonly ProjectChange[] {
      return cloneChanges(leftovers);
    },
    /** Edits kept apart from `changes()` until the creator chooses a version of their part. */
    waiting(): readonly ProjectChange[] {
      return Object.values(drafts)
        .filter(({ key }) => held.get(key) === "waiting")
        .map(({ key, content }) => ({ key, content }));
    },
    changes(): readonly ProjectChange[] {
      if (!settledReady && input.transferFrom !== undefined && !input.transferFrom.isBlocked()) {
        const merged = new Map<string, ProjectChange>();
        for (const change of input.transferFrom.changes()) merged.set(change.key, change);
        for (const { key, content } of shown()) merged.set(key, { key, content });
        return [...merged.values()];
      }
      const recovery = recoveredRenumber;
      if (recovery === undefined) return shown().map(({ key, content }) => ({ key, content }));
      const kept = shown().filter(
        (draft) => draft.renumber?.commit !== recovery.commit || !draft.renumber.applied,
      );
      const projection = projectedRecovery();
      return kept.map(({ key, content }) => ({
        key: key === projection?.from ? projection.to : key,
        content,
      }));
    },
    /**
     * The game changed under the edits. `applied` names the parts an Update wrote from them, and
     * `pressed` is the edit version at the press that led here: later steps come after it.
     */
    rebase(before: GameStep, after: GameStep, applied?: readonly string[], pressed = Infinity) {
      const from = place;
      place = input.place?.();
      const back = place !== undefined && place.next === from?.version;
      // A new version ends Redo, whoever made it. Undo and Redo walk to a version that is there.
      if (!back && (!place || ![from?.version, from?.next].includes(place.version)))
        future.length = 0;
      if (before.documentId === after.documentId || blocked) return;
      if (!settledReady) pendingRebases.push({ before, after, applied });
      if (from === undefined || place === undefined) return reconcile(before, after, applied);
      const later = past.filter((step) => step.version > pressed);
      const late = [...later];
      const stood = editsBefore([]);
      const was = left.get(place.version);
      reconcile(before, after, applied, false, late);
      // A later step that could not follow stays before the change, on the version it was made on.
      for (const step of later) step.place = { ...from, next: undefined };
      const followed = later.slice(later.length - late.length);
      if (!back) left.set(from.version, editsBefore(followed, stood));
      else if (was !== undefined && settledReady) putBack(was, later);
      // Edits without a step that Undo stepped over go along to the version before.
      if (back && opened?.version === from.version) opened = { ...place, next: undefined };
      for (const step of late) step.place = place;
      const older = past.filter((step) => !(back ? later : followed).includes(step));
      past.splice(0, past.length, ...older, ...late);
      // Made while the game went back, and in the way of it: the edit waits, without a step.
      for (const { key } of back ? later.flatMap((step) => step.after) : [])
        if (heldAs(key) === "waiting") {
          letGo(key, true);
          for (const [version, was] of left) left.set(version, withoutPart(was, key));
        }
      notify();
    },
    status() {
      return {
        /** Parts whose edit waits for the creator to choose a version. */
        waiting: Object.keys(drafts).filter((key) => held.get(key) === "waiting"),
        /** Waiting parts that may or may not have changed in the game: only the versions differ. */
        unknown: Object.keys(drafts).filter(
          (key) => held.get(key) === "waiting" && unknownBase.has(key),
        ),
        /** Documents merged with the game's where the creator's version of an entry stayed. */
        overlapping: Object.keys(drafts).filter((key) => overlapped.has(key)),
        /** Text parts whose edit was combined with a change the game made. */
        combined: Object.keys(drafts).filter((key) => combinedAt(key) !== undefined),
        /** Another page wrote first, so this page reads only until it reopens. */
        conflict: blocked || refused,
        busy,
        pending:
          pending.size > 0 || pendingRetirement !== undefined || recoveredRenumber !== undefined,
        error,
        canUndo: editWaits(),
        canRedo: next("redo") !== undefined,
      };
    },
    flush,
    async prepareRenumber(operation: DraftRenumber, version: number): Promise<void> {
      for (const key of [operation.from, operation.to])
        if (heldAs(key) === "waiting") throw new Error(waitingEdit(key));
      renumber = { operation, version };
      stage(shown());
      try {
        await flush();
      } catch (cause) {
        renumber = undefined;
        throw cause;
      }
    },
    cancelRenumber(): void {
      renumber = undefined;
    },
    /** Capture the Update boundary and begin a fresh typing group for later edits. */
    editVersion(): number {
      typing = undefined;
      return creatorEditVersion;
    },
    /**
     * Clear through a saved Update's edit version, or Discard when omitted. An Update names the
     * parts it applied, so an edit it left out keeps its record.
     */
    clear(appliedThrough?: number, move?: DraftMove, applied?: readonly string[]) {
      return clear(appliedThrough, move, undefined, applied);
    },
    discard,
    dispose() {
      disposed = true;
      liveJournals.delete(clientKey);
      ownership.release();
      clearTimeout(timer);
      if (pendingRetirement !== undefined) {
        pendingRetirement.previous.dispose();
        pendingRetirement = undefined;
      } else if (!settledReady && input.transferFrom !== undefined) {
        input.transferFrom.dispose();
      }
    },
  };
}
