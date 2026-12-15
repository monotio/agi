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
import { historyLifetimeGuard, readBodyRecords, updateBodyRecords } from "./gameBodyStorage.ts";
import { claimProjectSaveJournal, withUnownedJournal } from "./projectSaveJournal.ts";
import { rebaseWorldDraft, sameWorldGameContent } from "./projectWorld.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import type { ProjectHistoryState } from "../../../src/authoring/projectHistoryData.ts";
import {
  compileProjectDocuments,
  readBindingsDocument,
  readMusicDocument,
  ProjectDocumentCompileError,
} from "../../../src/authoring/projectDocuments.ts";
import {
  inspectProjectRemoval,
  launchRemovalMessages,
} from "../../../src/authoring/projectRemoval.ts";
import { inspectProjectReferences } from "../../../src/authoring/projectReferences.ts";
import { inspectProjectSourceDependencies } from "../../../src/authoring/projectSourceDependencies.ts";
import { pruneRoomLaunches } from "../../../src/authoring/launches.ts";
import { validateAuthoringState } from "../../../src/authoring/authoringState.ts";
import { openContainer } from "../../../src/container/container.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import { gameTestUsesRoom } from "../../../src/authoring/gameTestRoomUse.ts";
import { parseGameTests, serializeGameTests } from "../../../src/agent/gameTestFormat.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";

export interface DraftRemovalProblem {
  readonly document: string;
  readonly line?: number;
  readonly severity: "error";
  readonly message: string;
}
/** Draft deletion shares the admission inventory, but keeps broken uses editable. */
export function inspectPartDraftRemovals(
  snapshot: ProjectSnapshot,
  removals: readonly string[],
  profile: AgiProfile,
): readonly DraftRemovalProblem[] {
  if (!removals.length) return [];
  const documents = snapshot.documents();
  try {
    const bindings = readBindingsDocument(
      typeof documents["bindings"] === "string" ? documents["bindings"] : "{}",
    );
    const lastBuild = snapshot.lastAdmissibleBuild;
    const compiled = compileProjectDocuments({
      files: Object.fromEntries(lastBuild?.files() ?? []),
      documents,
      profileId: profile.id,
      ...(lastBuild === undefined
        ? {}
        : {
            base: {
              documents: lastBuild.documents(),
              profileId: lastBuild.identity.profileId,
            },
          }),
    });
    const image = inspectProjectReferences({
      container: openContainer(compiled.files(), { profile }),
      profile,
      bindings,
    });
    const world =
      typeof documents["world"] === "string"
        ? JSON.parse(documents["world"])
        : { rooms: {}, facts: {}, quests: {} };
    const authoring = validateAuthoringState({
      version: 1,
      bindings,
      world,
      ...(typeof documents["music"] === "string"
        ? { music: readMusicDocument(documents["music"]) }
        : {}),
    });
    const findings = inspectProjectRemoval({
      removals,
      image,
      authoring,
      references: documents["references"],
      drafts: [],
      savedBindings: bindings,
      profile,
    });
    const problems: DraftRemovalProblem[] = [];
    for (const finding of findings) {
      const logic = compiled.build.logics.find(
        (logic) => `logic:${logic.num}` === finding.document,
      );
      const command = finding.command;
      const pcs =
        finding.pc !== undefined
          ? [finding.pc]
          : image.references
              .filter(
                (ref) =>
                  ref.document === finding.document &&
                  ref.command === command &&
                  ("variable" in ref.target ||
                    removals.includes(`${ref.target.kind}:${ref.target.num}`)),
              )
              .map((ref) => ref.pc);
      for (const pc of pcs.length ? pcs : [undefined]) {
        const entry =
          pc === undefined ? undefined : logic?.sourceMap?.entries.find((entry) => entry.pc === pc);
        const start =
          entry && logic?.authoredStart !== undefined
            ? Math.max(0, entry.start - logic.authoredStart)
            : undefined;
        const line =
          start === undefined ? undefined : logic!.authored!.slice(0, start).split("\n").length;
        problems.push({ ...finding, severity: "error", ...(line === undefined ? {} : { line }) });
      }
    }
    // WORDS and OBJECT are complete documents. Their rows delete the document;
    // individual dictionary and inventory entries retain their editor actions.
    for (const key of removals.filter((key) => key === "words" || key === "inventory")) {
      for (const [document, source] of Object.entries(documents)) {
        if (!document.startsWith("logic:")) continue;
        if (typeof source === "string") {
          const uses = inspectProjectSourceDependencies({
            source,
            profile,
            bindings,
          }).references.filter((ref) => ref.dependency === key);
          for (const use of uses)
            problems.push({
              document,
              line: source.slice(0, use.start).split("\n").length,
              severity: "error",
              message: `${key} is still used by ${document} (${use.command}).`,
            });
        } else if (
          image.references.some(
            (ref) =>
              ref.document === document && ref.target.kind === (key === "words" ? "word" : "item"),
          )
        )
          problems.push({
            document,
            severity: "error",
            message: `${key} is still used by ${document}.`,
          });
      }
    }
    return problems.sort((a, b) =>
      a.document === b.document ? (a.line ?? 0) - (b.line ?? 0) : a.document < b.document ? -1 : 1,
    );
  } catch (cause) {
    return [
      {
        document: cause instanceof ProjectDocumentCompileError ? cause.key : removals[0]!,
        severity: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      },
    ];
  }
}

/** Remove a room's own metadata in the same undoable draft; never rewrite code. */
export function preparePartDraftRemoval(
  snapshot: ProjectSnapshot,
  key: string,
  profile: AgiProfile,
  room?: number,
  deleteTests = true,
) {
  const changes: ProjectChange[] = [{ key, content: null }];
  const documents = { ...snapshot.documents() };
  delete documents[key];
  const metadata: string[] = [];
  const removedRoom = room ?? (key.startsWith("logic:") ? Number(key.slice(6)) : undefined);
  if (removedRoom !== undefined && typeof documents["world"] === "string") {
    const world = validateAuthoringState({
      version: 1,
      bindings: {},
      world: JSON.parse(documents["world"]),
    }).world;
    metadata.push(...launchRemovalMessages(world.launches, new Set([key])));
    const next = pruneRoomLaunches(world, removedRoom);
    if (Object.hasOwn(world.rooms, String(removedRoom)) || next !== world) {
      delete next.rooms[String(removedRoom)];
      const content = JSON.stringify(next, null, 2);
      documents["world"] = content;
      changes.push({ key: "world", content });
    }
  }
  let testNotice = "";
  let testCount = 0;
  if (room !== undefined && documents["tests"] !== undefined) {
    try {
      const content = documents["tests"];
      const tests = parseGameTests(
        typeof content === "string" ? new TextEncoder().encode(content) : content,
        profile,
      );
      const kept = tests.tests.filter((test) => !gameTestUsesRoom(test, room, profile));
      testCount = tests.tests.length - kept.length;
      if (deleteTests && testCount > 0) {
        const content = new TextDecoder().decode(serializeGameTests(kept));
        documents["tests"] = content;
        changes.push({ key: "tests", content });
      }
    } catch (cause) {
      testNotice = `Tests could not be read. They will be kept. ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }
  const candidate = { ...snapshot, keys: Object.keys(documents), documents: () => documents };
  const problems = inspectPartDraftRemovals(candidate, [key], profile);
  const messages = [
    ...new Set(
      problems.map(
        (problem) =>
          `Used in ${documentLabel(problem.document)}${problem.line === undefined ? "" : ` line ${problem.line}`}`,
      ),
    ),
  ];
  return { changes, problems, messages, metadata, testNotice, testCount };
}

type Journal = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
const liveJournals = new Set<string>();
interface PartDraft {
  readonly projectId: string;
  readonly format: "monotio.agi.part-draft";
  readonly version: 1;
  readonly key: string;
  readonly lifetime: string;
  readonly receipt: string;
  readonly parent: string | null;
  readonly content: ProjectContent | null;
  readonly baseImage?: string | undefined;
  readonly renumber?: RenumberReceipt | undefined;
}
interface DraftMove {
  readonly from: string;
  readonly to: string;
}
interface DraftRenumber extends DraftMove {
  /** The History commit publishes the move in the same transaction as the project. */
  readonly commit: string;
  readonly before: string;
  readonly after: string;
}
type SavedHistory = Pick<ProjectHistoryState, "commits" | "cursor">;
type RenumberReceipt = DraftRenumber & {
  readonly owner: string;
  readonly applied: boolean;
  readonly worldBefore?: string | null;
};
interface DraftEdit {
  before: ProjectChange[];
  after: ProjectChange[];
  version: number;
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
const moveConflictError =
  "Both resource numbers have new drafts. Resolve the edits before retrying.";

function readKeys(raw: unknown): readonly string[] {
  if (raw === undefined) return [];
  const row = raw as { format?: unknown; version?: unknown; keys?: unknown };
  if (
    row.format !== "monotio.agi.part-drafts" ||
    row.version !== 1 ||
    !Array.isArray(row.keys) ||
    row.keys.some((key: unknown) => typeof key !== "string")
  )
    throw new Error("This draft version needs a newer app. Reopen after updating.");
  for (const key of row.keys) checkProjectDocumentKey(key);
  return row.keys;
}
function readDraft(raw: unknown): PartDraft | undefined {
  if (raw === undefined) return undefined;
  const draft = raw as PartDraft;
  if (draft.format !== "monotio.agi.part-draft" || draft.version !== 1)
    throw new Error("This draft version needs a newer app. Reopen after updating.");
  checkProjectDocumentKey(draft.key);
  const move = draft.renumber;
  if (
    typeof draft.receipt !== "string" ||
    typeof draft.lifetime !== "string" ||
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
  return draft;
}

function decodeDraftJournal(text: string) {
  const { deletion, arrival, ...raw } = JSON.parse(text) as PartDraft & {
    deletion?: Pick<DraftDeletion, "parent" | "move">;
    arrival?: DraftArrival;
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
  const content = raw.content === null ? null : readProjectWorkspace(raw.content)[raw.key];
  return { draft: readDraft({ ...raw, content })!, deletion, arrival };
}

function savedHistoryAncestors(history: SavedHistory | undefined): ReadonlySet<string> {
  const parents = new Map(history?.commits.map(({ id, parent }) => [id, parent]));
  const commits = new Set<string>();
  for (let id = history?.cursor; id && parents.has(id) && !commits.has(id); id = parents.get(id))
    commits.add(id);
  return commits;
}

/** Check the backup's own project lifetime without opening a writer or claiming recovery. */
export async function hasStoredPartDrafts(
  projectId: string,
  lifetime: string,
  savedDocuments: () => Readonly<Record<string, ProjectContent>>,
  savedHistory?: SavedHistory,
): Promise<boolean> {
  const manifest = `part-drafts/${projectId}`;
  const prefix = `monotio_agi.${manifest}/`;
  const readJournals = () => {
    const journals = new Map<string, PartDraft>();
    if (typeof localStorage !== "undefined")
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const text = localStorage.getItem(key);
        if (text === null) continue;
        const { draft } = decodeDraftJournal(text);
        if (draft.lifetime === lifetime) journals.set(key, draft);
      }
    return journals;
  };
  // A flush can remove a journal after the IndexedDB snapshot has been taken.
  const journalsBefore = readJournals();
  const { head, records } = await readBodyRecords(manifest, (raw) =>
    readKeys(raw).map((key) => `${manifest}/${key}`),
  );
  if (readKeys(head).some((key) => !records.has(`${manifest}/${key}`)))
    throw new Error("This draft is damaged. Download your unsaved edits.");
  const drafts = new Map<string, PartDraft>();
  const superseded = new Set<string>();
  for (const raw of records.values()) {
    const draft = readDraft(raw);
    if (draft?.lifetime === lifetime) drafts.set(draft.receipt, draft);
  }
  for (const draft of journalsBefore.values()) drafts.set(draft.receipt, draft);
  for (const [key, draft] of readJournals()) {
    const replaced = journalsBefore.get(key);
    if (replaced?.key === draft.key && replaced.receipt !== draft.receipt)
      superseded.add(replaced.receipt);
    drafts.set(draft.receipt, draft);
  }
  for (const draft of drafts.values()) {
    const parent = draft.parent === null ? undefined : drafts.get(draft.parent);
    if (parent?.key === draft.key && parent.receipt !== draft.receipt)
      superseded.add(parent.receipt);
  }
  if (drafts.size === 0) return false;
  const documents = savedDocuments();
  const committed = savedHistoryAncestors(savedHistory);
  for (const draft of drafts.values()) {
    if (superseded.has(draft.receipt)) continue;
    const move = draft.renumber;
    const accepted = move !== undefined && committed.has(move.commit);
    if (accepted && move.applied) continue;
    const key = accepted && draft.key === move.from ? move.to : draft.key;
    const same = key === "world" ? sameWorldGameContent : sameProjectContent;
    const content = accepted ? draft.content : (move?.worldBefore ?? draft.content);
    if (!same(content, documents[key])) return true;
  }
  return false;
}

interface TransferredPartDraftEntry {
  readonly key: string;
  readonly draftReceipt: string;
  readonly storedReceipt: string | null;
  readonly content: ProjectContent | null;
  readonly baseImage: string | undefined;
  readonly renumber: PartDraft["renumber"];
  readonly editVersion: number;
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
interface PartDraftTransferSource {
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
export function openProjectDrafts(input: {
  projectId: string;
  lifetime: string;
  journal?: Journal;
  changed?(): void;
  delay?: number;
  currentImage?(): string;
  savedHistory?: SavedHistory;
  canWrite?(): boolean;
  read?(key: string): ProjectContent | undefined;
  transferFrom?: PartDraftTransferSource;
}) {
  const storage = input.journal ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  const manifest = `part-drafts/${input.projectId}`;
  const prefix = `monotio_agi.${manifest}/`;
  const client = crypto.randomUUID();
  const clientKey = `${prefix}${client}`;
  const ownership = claimProjectSaveJournal(clientKey);
  liveJournals.add(clientKey);
  const drafts: Record<string, PartDraft> = {};
  const receipts: Record<string, string> = {};
  const recoveredJournals: Record<string, string[]> = {};
  const pending = new Set<string>();
  const creatorVersions = new Map<string, number>();
  const deleting = new Map<string, DraftDeletion>();
  let arriving: DraftArrival | undefined;
  const localKeys = new Set<string>();
  const seededTransferKeys = new Set<string>();
  const unseededLocalBefore = new Map<string, { key: string; content: ProjectContent | null }>();
  const pendingRebases: {
    before: { documentId: string; world: ProjectContent | undefined };
    after: { documentId: string; world: ProjectContent | undefined };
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
  const past: DraftEdit[] = [];
  const future: DraftEdit[] = [];
  let typing: string | undefined;
  let creatorEditVersion = 0;
  let renumber: ActiveDraftRenumber | undefined;
  let recoveredRenumber: RenumberReceipt | undefined;
  const savedCommits = savedHistoryAncestors(input.savedHistory);
  const observers = new Set<() => void>();
  const notify = () => {
    input.changed?.();
    for (const observer of observers) observer();
  };
  const journalKey = (key: string) => `${prefix}${client}/${key}`;
  function encode(draft: PartDraft): string {
    const deletion = deleting.get(draft.key);
    return JSON.stringify({
      ...draft,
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
  function moveDraft(draft: PartDraft, key: string, parent: string | null): PartDraft {
    const { renumber: _renumber, ...moved } = draft;
    return { ...moved, key, projectId: `${manifest}/${key}`, parent };
  }
  function checkWriter(): void {
    if (disposed) throw new Error("Open this project again to save changes.");
    if (input.canWrite?.() === false)
      throw new Error("The game changed in another tab. Download your unsaved edits, then reopen.");
  }
  async function claimRecovery(owner: string, recover: () => Promise<void>): Promise<void> {
    if (liveJournals.has(owner)) return;
    if (typeof navigator !== "undefined" && navigator.locks)
      await withUnownedJournal(owner, recover);
    else await recover();
  }
  const initialTransfer = input.transferFrom?.synchronousTransferSnapshot();
  if (
    initialTransfer !== undefined &&
    !initialTransfer.blocked &&
    (initialTransfer.entries.length > 0 || initialTransfer.renumber !== undefined) &&
    !initialTransfer.entries.some(
      (entry) =>
        entry.baseImage !== undefined &&
        input.currentImage !== undefined &&
        entry.baseImage !== input.currentImage(),
    )
  ) {
    renumber = initialTransfer.renumber;
    if (renumber !== undefined) creatorEditVersion = initialTransfer.editVersion;
    // Journal carried catalog drafts synchronously so closing inside saved()
    // before ready finishes still recovers them under the remix store.
    for (const entry of initialTransfer.entries) {
      const draft: PartDraft = {
        projectId: `${manifest}/${entry.key}`,
        format: "monotio.agi.part-draft",
        version: 1,
        key: entry.key,
        lifetime: input.lifetime,
        receipt: crypto.randomUUID(),
        parent: null,
        baseImage: input.currentImage?.() ?? entry.baseImage,
        renumber: entry.renumber && { ...entry.renumber, owner: client },
        content: entry.content instanceof Uint8Array ? entry.content.slice() : entry.content,
      };
      drafts[entry.key] = draft;
      if (renumber !== undefined) creatorVersions.set(entry.key, entry.editVersion);
      seededTransferKeys.add(entry.key);
      pending.add(entry.key);
      try {
        storage?.setItem(journalKey(entry.key), encode(draft));
      } catch {
        error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
      }
    }
    if (initialTransfer.past.length) {
      past.push(
        ...initialTransfer.past.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
          version: renumber === undefined ? 0 : step.version,
        })),
      );
    }
    if (initialTransfer.future.length) {
      future.push(
        ...initialTransfer.future.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
          version: renumber === undefined ? 0 : step.version,
        })),
      );
    }
    seededHistory = true;
  }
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
      receipts[draft.key] = draft.receipt;
      destinationKeys.add(draft.key);
      if (seededTransferKeys.has(draft.key) && !localKeys.has(draft.key)) {
        // Another tab already saved a draft under the destination; discard the provisional seed.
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
    const journalKeys = () =>
      Array.from({ length: storage?.length ?? 0 }, (_, index) => storage!.key(index)).filter(
        (key): key is string => key?.startsWith(prefix) === true,
      );
    const journalOwner = (key: string) => key.slice(0, key.lastIndexOf("/"));
    const recover = (
      key: string,
      { draft, deletion, arrival }: ReturnType<typeof decodeDraftJournal>,
    ) => {
      let recovered = draft;
      if (recovered.lifetime !== input.lifetime) return;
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
          recovered = moveDraft(draft, destination.key, current);
        }
      }
      destinationKeys.add(recovered.key);
      if (
        seededTransferKeys.has(recovered.key) &&
        !localKeys.has(recovered.key) &&
        !Object.hasOwn(receipts, recovered.key)
      ) {
        delete drafts[recovered.key];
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
      const retainJournal = () => (recoveredJournals[recovered.key] ??= []).push(key);
      if (receipts[recovered.key] === recovered.receipt || alreadyApplied) storage!.removeItem(key);
      else if (current?.receipt === recovered.receipt) retainJournal();
      else if (
        (current?.receipt ?? null) === recovered.parent ||
        (parentDeleted && deletion.move === undefined)
      ) {
        recovered = { ...recovered, parent: current?.receipt ?? null };
        drafts[recovered.key] = recovered;
        pending.add(recovered.key);
        try {
          storage!.setItem(journalKey(recovered.key), encode(recovered));
          storage!.removeItem(key);
        } catch {
          retainJournal();
          error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
        }
      } else {
        blocked = true;
        error = draftConflict;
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
        drafts[from] = moveDraft(latestSource, from, sourceParent);
        drafts[to] = moveDraft(draft, to, draft.parent);
        destinationKeys.add(from);
        destinationKeys.add(to);
        // Keep the journal as the recovery record until the creator resolves the edits.
        (recoveredJournals[from] ??= []).push(...sources.map(([key]) => key));
        (recoveredJournals[to] ??= []).push(key);
        pending.add(from);
        pending.add(to);
        if (!blocked) error = moveConflictError;
        blocked = true;
      }
      return handled;
    };
    const savedRenumbers = () =>
      Object.values(drafts).flatMap(({ key, renumber: move }) =>
        move !== undefined && savedCommits.has(move.commit) && (move.applied || key === move.from)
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
          const entries = new Map<string, ReturnType<typeof decodeDraftJournal>>();
          for (const key of keys) {
            const text = storage!.getItem(key);
            if (text !== null) entries.set(key, decodeDraftJournal(text));
          }
          const handled = recoverArrivals(entries);
          for (const [key, entry] of entries) if (!handled.has(key)) recover(key, entry);
          if (blocked || recoveredRenumber !== undefined) return;
          recoveredRenumber = savedRenumbers().find((move) => `${prefix}${move.owner}` === owner);
          if (recoveredRenumber === undefined) return;
          try {
            await finishRecoveredRenumber();
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
            if (error.includes("another tab")) blocked = true;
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
      for (const draft of Object.values(drafts)) {
        if (draft.baseImage !== step.before.documentId) continue;
        const rebasedDraft: PartDraft = {
          ...draft,
          receipt: crypto.randomUUID(),
          parent: receipts[draft.key] ?? draft.parent,
          baseImage: step.after.documentId,
          content:
            draft.key === "world"
              ? rebaseWorldDraft(step.before.world, step.after.world, draft.content)
              : draft.content,
        };
        drafts[draft.key] = rebasedDraft;
        pending.add(draft.key);
        try {
          storage?.setItem(journalKey(draft.key), encode(rebasedDraft));
        } catch {
          error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
        }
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
      )
        drafts[draft.key] = {
          ...draft,
          baseImage: move.before,
          content: move.worldBefore ?? draft.content,
        };
      else inspectBase(draft);
    }
    const clearProvisionalSeed = () => {
      for (const key of seededTransferKeys) {
        if (localKeys.has(key) || destinationKeys.has(key)) continue;
        delete drafts[key];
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
        let content = entry.content;
        for (const step of transferRebases) {
          if (baseImage !== step.before.documentId) continue;
          baseImage = step.after.documentId;
          if (entry.key === "world")
            content = rebaseWorldDraft(step.before.world, step.after.world, content);
        }
        return { ...entry, baseImage, content };
      });
      const staleTransfer =
        transferred.blocked ||
        rebasedEntries.some(
          (entry) =>
            entry.baseImage !== undefined &&
            input.currentImage !== undefined &&
            entry.baseImage !== input.currentImage(),
        );
      if (staleTransfer || rebasedEntries.length === 0) {
        clearProvisionalSeed();
        input.transferFrom.dispose();
      } else {
        const conflict = rebasedEntries.some(
          (entry) =>
            Object.hasOwn(receipts, entry.key) ||
            destinationKeys.has(entry.key) ||
            (Object.hasOwn(drafts, entry.key) &&
              !localKeys.has(entry.key) &&
              !seededTransferKeys.has(entry.key)),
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
            if (!localKeys.has(entry.key) && !seededTransferKeys.has(entry.key)) {
              const draft: PartDraft = {
                projectId: `${manifest}/${entry.key}`,
                format: "monotio.agi.part-draft",
                version: 1,
                key: entry.key,
                lifetime: input.lifetime,
                receipt: crypto.randomUUID(),
                parent: null,
                baseImage: input.currentImage?.() ?? entry.baseImage,
                renumber: entry.renumber && { ...entry.renumber, owner: client },
                content:
                  entry.content instanceof Uint8Array ? entry.content.slice() : entry.content,
              };
              drafts[entry.key] = draft;
              if (renumber !== undefined) creatorVersions.set(entry.key, entry.editVersion);
              pending.add(entry.key);
              try {
                storage?.setItem(journalKey(entry.key), encode(draft));
              } catch {
                error =
                  "Browser storage could not keep a recovery copy. Retry saving before closing.";
              }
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
          if (!seededHistory) {
            const hadLocalEdits = past.length > 0;
            if (transferred.past.length) {
              past.unshift(
                ...transferred.past.map((step) => ({
                  before: cloneChanges(step.before),
                  after: cloneChanges(step.after),
                  version: renumber === undefined ? 0 : step.version,
                })),
              );
            }
            if (!hadLocalEdits && transferred.future.length) {
              future.push(
                ...transferred.future.map((step) => ({
                  before: cloneChanges(step.before),
                  after: cloneChanges(step.after),
                  version: renumber === undefined ? 0 : step.version,
                })),
              );
            }
          }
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
    const receipt = receipts[key] ?? null;
    await updateBodyRecords(
      manifest,
      (raw) => ({
        reads: [`${manifest}/${key}`],
        complete(records) {
          checkWriter();
          const previous = readDraft(records.get(`${manifest}/${key}`));
          if ((previous?.receipt ?? null) !== receipt)
            throw new Error(
              "This part changed in another tab. Download your unsaved edits, then reopen.",
            );
          const keys = [...new Set([...readKeys(raw), key])].sort();
          return {
            result: undefined,
            puts: [
              { projectId: manifest, format: "monotio.agi.part-drafts", version: 1, keys },
              { ...draft, projectId: `${manifest}/${key}` },
            ],
          };
        },
      }),
      historyLifetimeGuard(input.projectId as never, input.lifetime),
    );
    receipts[key] = draft.receipt;
    for (const old of recoveredJournals[key] ?? []) storage?.removeItem(old);
    delete recoveredJournals[key];
    if (drafts[key] === draft) {
      pending.delete(key);
      storage?.removeItem(journalKey(key));
    } else {
      // Rebase a newer local edit on the acknowledged receipt before crash recovery.
      drafts[key] = { ...drafts[key]!, parent: draft.receipt };
      storage?.setItem(journalKey(key), encode(drafts[key]!));
    }
  }
  async function retirePending(): Promise<void> {
    if (pendingRetirement === undefined) return;
    const currentRetirement = pendingRetirement;
    if (currentRetirement.entries.some((entry) => !Object.hasOwn(receipts, entry.key))) return;
    await currentRetirement.previous.retire(currentRetirement.entries);
    if (pendingRetirement === currentRetirement) pendingRetirement = undefined;
    currentRetirement.previous.dispose();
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
            throw new Error(
              "A draft changed in another tab. Download your unsaved edits, then reopen.",
            );
        }
        while (pending.size) await persist([...pending][0]!);
        await retirePending();
        error = "";
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
        throw cause;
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
  function stage(
    changes: readonly ProjectChange[],
    creatorEdit = false,
    worldBefore?: string | null,
  ): void {
    checkWriter();
    for (const { key } of changes) checkProjectDocumentKey(key);
    if (creatorEdit) creatorEditVersion++;
    for (const { key, content } of changes) {
      if (creatorEdit) creatorVersions.set(key, creatorEditVersion);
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
      const draft: PartDraft = {
        projectId: `${manifest}/${key}`,
        format: "monotio.agi.part-draft",
        version: 1,
        key,
        lifetime: input.lifetime,
        receipt: crypto.randomUUID(),
        parent,
        baseImage: input.currentImage?.(),
        ...(renumber === undefined
          ? { renumber: recoveryMarker }
          : {
              renumber: {
                ...renumber.operation,
                owner: client,
                applied: (creatorVersions.get(key) ?? 0) <= renumber.version,
                ...(key === "world" && worldBefore !== undefined ? { worldBefore } : {}),
              },
            }),
        content: content instanceof Uint8Array ? content.slice() : content,
      };
      drafts[key] = draft;
      localKeys.add(key);
      pending.add(key);
      try {
        storage?.setItem(journalKey(key), encode(draft));
        if (conflict !== undefined) {
          // The replacement carries the same move parents and receipt.
          for (const old of recoveredJournals[key] ?? []) storage?.removeItem(old);
          delete recoveredJournals[key];
        }
      } catch {
        error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
      }
    }
    scheduleFlush();
  }
  function record(changes: readonly ProjectChange[], groupTyping = false): void {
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
      if (Object.hasOwn(drafts, key)) return { key, content: drafts[key]!.content };
      if (inherited?.has(key)) {
        const content = inherited.get(key)!;
        return { key, content: content instanceof Uint8Array ? content.slice() : content };
      }
      const entry: { key: string; content: ProjectContent | null } = {
        key,
        content: input.read?.(key) ?? null,
      };
      if (!settledReady && input.transferFrom !== undefined && !unseededLocalBefore.has(key))
        unseededLocalBefore.set(key, entry);
      return entry;
    });
    const key = edits.length === 1 ? edits[0]!.key : undefined;
    const merge =
      groupTyping &&
      key !== undefined &&
      (key === "notes" || key.startsWith("logic:")) &&
      typing === key &&
      future.length === 0;
    stage(edits, true);
    const after = edits.map(({ key }) => ({ key, content: drafts[key]!.content }));
    if (merge && past.length) Object.assign(past.at(-1)!, { after, version: creatorEditVersion });
    else past.push({ before, after, version: creatorEditVersion });
    typing = groupTyping ? key : undefined;
    future.length = 0;
    notify();
  }
  async function finishRecoveredRenumber(): Promise<void> {
    const operation = recoveredRenumber!;
    const source = drafts[operation.from];
    const sourceReceipt = source?.renumber;
    const move = sourceReceipt?.commit === operation.commit ? operation : undefined;
    const image = input.currentImage?.();
    // A stale tab must leave the saved move available to the matching game.
    const edits = Object.values(drafts);
    for (const { renumber, baseImage } of edits) {
      if (renumber?.commit !== operation.commit || renumber.applied || baseImage === image)
        continue;
      if (baseImage !== operation.before || image !== operation.after)
        throw new Error(
          "The game changed in another tab. Download your unsaved edits, then reopen.",
        );
    }
    // Let the same receipt checks and move transaction handle reopening and live cleanup.
    for (const draft of edits) {
      if (draft.renumber?.commit === operation.commit) {
        if (draft.renumber.applied) continue;
        if (draft.baseImage === operation.before && image === operation.after) {
          if (draft.key === move?.from) drafts[draft.key] = { ...draft, baseImage: image };
          else {
            drafts[draft.key] = {
              ...draft,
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
  function clear(
    expectedEditVersion = creatorEditVersion,
    requestedMove?: DraftMove,
    recovering?: RenumberReceipt,
  ): Promise<void> {
    const later = (key: string) => (creatorVersions.get(key) ?? 0) > expectedEditVersion;
    typing = undefined;
    clearTimeout(timer);
    const discard = async () => {
      checkWriter();
      if (requestedMove !== undefined) {
        checkProjectDocumentKey(requestedMove.from);
        checkProjectDocumentKey(requestedMove.to);
      }
      const move = requestedMove?.from === requestedMove?.to ? undefined : requestedMove;
      const previousArrival = arriving;
      const { cleared, moved } = await updateBodyRecords<{
        cleared: string[];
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
                (key) => key === move?.from || (Object.hasOwn(drafts, key) && !later(key)),
              );
              const checked = new Set(cleared);
              if (move !== undefined) checked.add(move.to);
              if (recovering !== undefined)
                for (const key of keys)
                  if (drafts[key]?.renumber?.commit === recovering.commit) checked.add(key);
              for (const key of checked)
                if (readDraft(records.get(`${manifest}/${key}`))?.receipt !== receipts[key])
                  throw new Error("A draft changed in another tab. Reopen before discarding.");
              const source = move !== undefined && later(move.from) ? drafts[move.from] : undefined;
              if (source !== undefined && move !== undefined && later(move.to))
                throw new Error(moveConflictError);
              const moved =
                source !== undefined && move !== undefined
                  ? moveDraft(source, move.to, null)
                  : undefined;
              if (move !== undefined && !later(move.to))
                arriving = {
                  ...move,
                  owner: recovering?.owner ?? client,
                  sourceParent: receipts[move.from] ?? null,
                  parent: receipts[move.to] ?? null,
                  receipt: moved?.receipt ?? null,
                };
              const remaining = readKeys(raw).filter((key) => !cleared.includes(key));
              if (moved !== undefined) remaining.push(moved.key);
              for (const key of cleared) {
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
              if (source !== undefined && pending.has(source.key))
                storage?.setItem(journalKey(source.key), encode(source));
              if (!cleared.length) return { result: { cleared, moved } };
              return {
                result: { cleared, moved },
                deletes: cleared.map((key) => `${manifest}/${key}`),
                puts: [
                  {
                    projectId: manifest,
                    format: "monotio.agi.part-drafts",
                    version: 1,
                    keys: remaining.sort(),
                  },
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
      if (disposed && move !== undefined) {
        if (later(move.from) && later(move.to)) throw new Error(moveConflictError);
        return;
      }
      if (moved !== undefined) receipts[moved.key] = moved.receipt;
      const movedSource = move === undefined ? undefined : drafts[move.from];
      const sourceVersion = move === undefined ? 0 : (creatorVersions.get(move.from) ?? 0);
      const moveConflict = move !== undefined && later(move.from) && later(move.to);
      if (!moveConflict) arriving = undefined;
      for (const key of cleared) {
        if (key !== moved?.key) delete receipts[key];
        if (moveConflict && (key === move.from || key === move.to)) continue;
        const latest = drafts[key];
        if (latest !== undefined && later(key) && key !== move?.from) {
          const draft = { ...latest, parent: receipts[key] ?? null };
          drafts[key] = draft;
          try {
            storage?.setItem(journalKey(key), encode(draft));
          } catch {
            error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
            continue;
          }
        } else {
          delete drafts[key];
          creatorVersions.delete(key);
          pending.delete(key);
          if (key !== move?.from) storage?.removeItem(journalKey(key));
        }
        for (const old of recoveredJournals[key] ?? []) storage?.removeItem(old);
        delete recoveredJournals[key];
      }
      if (moveConflict) {
        blocked = true;
        error = moveConflictError;
        notify();
        throw new Error(error);
      }
      if (move !== undefined) {
        if (movedSource !== undefined && sourceVersion > expectedEditVersion) {
          const latest = moveDraft(movedSource, move.to, moved?.receipt ?? null);
          drafts[move.to] = latest;
          creatorVersions.set(move.to, sourceVersion);
          if (latest.receipt !== moved?.receipt) {
            pending.add(move.to);
            try {
              storage?.setItem(journalKey(move.to), encode(latest));
            } catch {
              error =
                "Browser storage could not keep a recovery copy. Retry saving before closing.";
              (recoveredJournals[move.to] ??= []).push(journalKey(move.from));
            }
          }
        }
        if (!recoveredJournals[move.to]?.includes(journalKey(move.from)))
          storage?.removeItem(journalKey(move.from));
      }
      for (const history of [past, future]) {
        const remaining = history.filter((edit) => edit.version > expectedEditVersion);
        if (move !== undefined) {
          const beforeMove =
            !recovering && history === past
              ? remaining.flatMap((edit) => edit.before).find((entry) => entry.key === move.from)
              : undefined;
          const committed = beforeMove === undefined ? undefined : input.read?.(move.to);
          if (committed !== undefined) Object.assign(beforeMove!, { content: committed });
          for (const edit of remaining) {
            for (const entry of [...edit.before, ...edit.after])
              if (entry.key === move.from) Object.assign(entry, { key: move.to });
          }
        }
        history.splice(0, history.length, ...remaining);
      }
      if (move !== undefined && renumber?.operation.from === move.from) renumber = undefined;
      if (expectedEditVersion === creatorEditVersion) {
        error = "";
        blocked = false;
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
    };
    if (recovering !== undefined) return discard();
    const result = tail.then(async () => {
      await ready;
      await discard();
    });
    tail = result.catch(() => {});
    return result;
  }
  return {
    ready,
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
      if (!settledReady || blocked) return undefined;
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
          renumber: draft.renumber,
          editVersion: creatorVersions.get(draft.key) ?? 0,
        })),
        past: past.map((step) => ({
          version: step.version,
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
        future: future.map((step) => ({
          version: step.version,
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
      };
    },
    async snapshotForTransfer(): Promise<TransferredPartDraftSnapshot> {
      clearTimeout(timer);
      await ready;
      await tail;
      if (blocked) return { blocked: true, entries: [], past: [], future: [], editVersion: 0 };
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
          renumber: draft.renumber,
          editVersion: creatorVersions.get(draft.key) ?? 0,
        })),
        past: past.map((step) => ({
          version: step.version,
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
        future: future.map((step) => ({
          version: step.version,
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
      };
    },
    async retire(
      copied: readonly Pick<TransferredPartDraftEntry, "key" | "draftReceipt" | "storedReceipt">[],
    ): Promise<void> {
      clearTimeout(timer);
      await ready;
      await tail;
      if (copied.length === 0) return;
      const copiedByKey = new Map(copied.map((entry) => [entry.key, entry]));
      const retiredKeys = new Set<string>();
      await updateBodyRecords(manifest, (raw) => {
        const existingKeys = readKeys(raw);
        const keysToRead = copied
          .map((entry) => entry.key)
          .filter((key) => existingKeys.includes(key));
        if (raw === undefined && keysToRead.length === 0) {
          for (const entry of copied) if (entry.storedReceipt === null) retiredKeys.add(entry.key);
          return { result: undefined };
        }
        return {
          reads: keysToRead.map((key) => `${manifest}/${key}`),
          complete(records) {
            const deletes: string[] = [];
            for (const entry of copied) {
              const stored = readDraft(records.get(`${manifest}/${entry.key}`));
              if ((stored?.receipt ?? null) !== entry.storedReceipt) continue;
              retiredKeys.add(entry.key);
              if (stored !== undefined) deletes.push(`${manifest}/${entry.key}`);
            }
            const remaining = existingKeys.filter((key) => !retiredKeys.has(key));
            const puts =
              raw !== undefined || remaining.length > 0
                ? [
                    {
                      projectId: manifest,
                      format: "monotio.agi.part-drafts",
                      version: 1,
                      keys: remaining,
                    },
                  ]
                : [];
            return { result: undefined, deletes, puts };
          },
        };
      });
      for (const key of retiredKeys) {
        const entry = copiedByKey.get(key)!;
        if (drafts[key]?.receipt === entry.draftReceipt) {
          delete drafts[key];
          pending.delete(key);
          storage?.removeItem(journalKey(key));
          for (const old of recoveredJournals[key] ?? []) storage?.removeItem(old);
          delete recoveredJournals[key];
        }
        if ((receipts[key] ?? null) === entry.storedReceipt) delete receipts[key];
      }
    },
    subscribe(observer: () => void) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    stage(changes: readonly ProjectChange[]) {
      record(changes, true);
    },
    stageTransaction(changes: readonly ProjectChange[]) {
      record(changes);
    },
    /** Focus loss ends a typing group independently of rendering and save speed. */
    endTyping(): void {
      typing = undefined;
    },
    undo(): boolean {
      const edit = past.at(-1);
      if (!edit) return false;
      stage(edit.before, true);
      edit.version = creatorEditVersion;
      typing = undefined;
      past.pop();
      future.push(edit);
      notify();
      return true;
    },
    redo(): boolean {
      const edit = future.at(-1);
      if (!edit) return false;
      stage(edit.after, true);
      edit.version = creatorEditVersion;
      typing = undefined;
      future.pop();
      past.push(edit);
      notify();
      return true;
    },
    changes(): readonly ProjectChange[] {
      if (!settledReady && input.transferFrom !== undefined && !input.transferFrom.isBlocked()) {
        const merged = new Map<string, ProjectChange>();
        for (const change of input.transferFrom.changes()) merged.set(change.key, change);
        for (const { key, content } of Object.values(drafts)) merged.set(key, { key, content });
        return [...merged.values()];
      }
      const recovery = recoveredRenumber;
      if (recovery === undefined)
        return Object.values(drafts).map(({ key, content }) => ({ key, content }));
      const kept = Object.values(drafts).filter(
        (draft) => draft.renumber?.commit !== recovery.commit || !draft.renumber.applied,
      );
      const projection = projectedRecovery();
      return kept.map(({ key, content }) => ({
        key: key === projection?.from ? projection.to : key,
        content,
      }));
    },
    rebase(
      before: { documentId: string; world: ProjectContent | undefined },
      after: { documentId: string; world: ProjectContent | undefined },
    ) {
      if (before.documentId === after.documentId || blocked) return;
      if (!settledReady) pendingRebases.push({ before, after });
      if (
        Object.values(drafts).some(
          (draft) => draft.baseImage !== undefined && draft.baseImage !== before.documentId,
        )
      )
        return;
      const changes = Object.values(drafts).map((draft) => ({
        key: draft.key,
        content:
          draft.key === "world"
            ? rebaseWorldDraft(before.world, after.world, draft.content)
            : draft.content,
      }));
      if (!changes.length) return;
      const worldDraft = drafts["world"]?.content;
      const originalWorld =
        typeof worldDraft === "string" &&
        renumber?.operation.before === before.documentId &&
        renumber.operation.after === after.documentId
          ? changes.find(({ key }) => key === "world")?.content === worldDraft
            ? null
            : worldDraft
          : undefined;
      stage(changes, false, originalWorld);
      for (const transaction of [...past, ...future])
        for (const change of [...transaction.before, ...transaction.after])
          if (change.key === "world")
            Object.assign(change, {
              content: rebaseWorldDraft(before.world, after.world, change.content),
            });
      notify();
    },
    status() {
      return {
        busy,
        pending:
          pending.size > 0 || pendingRetirement !== undefined || recoveredRenumber !== undefined,
        error,
        canUndo: past.length > 0,
        canRedo: future.length > 0,
      };
    },
    flush,
    async prepareRenumber(operation: DraftRenumber, version: number): Promise<void> {
      renumber = { operation, version };
      stage(Object.values(drafts));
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
    clear(expectedEditVersion?: number, move?: DraftMove) {
      return clear(expectedEditVersion, move);
    },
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
