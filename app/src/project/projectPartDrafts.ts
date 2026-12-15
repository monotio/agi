/** Per-part working copies, with a synchronous journal until IndexedDB acknowledges them. */
import type { ProjectChange, ProjectContent } from "../../../src/authoring/projectContent.ts";
import { checkProjectDocumentKey } from "../../../src/authoring/projectDocumentKey.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { historyLifetimeGuard, readBodyRecords, updateBodyRecords } from "./gameBodyStorage.ts";
import { claimProjectSaveJournal, withUnownedJournal } from "./projectSaveJournal.ts";
import { rebaseWorldDraft } from "./projectWorld.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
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
}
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
  if (
    draft.content !== null &&
    typeof draft.content !== "string" &&
    !(draft.content instanceof Uint8Array)
  )
    throw new Error("This draft is damaged. Download your unsaved edits.");
  return draft;
}
interface TransferredPartDraftEntry {
  readonly key: string;
  readonly draftReceipt: string;
  readonly storedReceipt: string | null;
  readonly content: ProjectContent | null;
  readonly baseImage: string | undefined;
}
interface TransferredPartDraftSnapshot {
  readonly blocked: boolean;
  readonly entries: readonly TransferredPartDraftEntry[];
  readonly past: readonly { before: ProjectChange[]; after: ProjectChange[] }[];
  readonly future: readonly { before: ProjectChange[]; after: ProjectChange[] }[];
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
  const past: { before: ProjectChange[]; after: ProjectChange[] }[] = [];
  const future: { before: ProjectChange[]; after: ProjectChange[] }[] = [];
  let typing: string | undefined;
  let creatorEditVersion = 0;
  const observers = new Set<() => void>();
  const notify = () => {
    input.changed?.();
    for (const observer of observers) observer();
  };
  const journalKey = (key: string) => `${prefix}${client}/${key}`;
  function encode(draft: PartDraft): string {
    return JSON.stringify({
      ...draft,
      content:
        draft.content === null ? null : writeProjectWorkspace({ [draft.key]: draft.content }),
    });
  }
  function decode(text: string): PartDraft {
    const raw = JSON.parse(text) as PartDraft;
    const content = raw.content === null ? null : readProjectWorkspace(raw.content)[raw.key]!;
    return readDraft({ ...raw, content })!;
  }
  function checkWriter(): void {
    if (disposed) throw new Error("Open this project again to save changes.");
    if (input.canWrite?.() === false)
      throw new Error("The game changed in another tab. Download your unsaved edits, then reopen.");
  }
  const initialTransfer = input.transferFrom?.synchronousTransferSnapshot();
  if (
    initialTransfer !== undefined &&
    !initialTransfer.blocked &&
    initialTransfer.entries.length > 0 &&
    !initialTransfer.entries.some(
      (entry) =>
        entry.baseImage !== undefined &&
        input.currentImage !== undefined &&
        entry.baseImage !== input.currentImage(),
    )
  ) {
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
        content: entry.content instanceof Uint8Array ? entry.content.slice() : entry.content,
      };
      drafts[entry.key] = draft;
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
        })),
      );
    }
    if (initialTransfer.future.length) {
      future.push(
        ...initialTransfer.future.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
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
    const journalKeys = Array.from({ length: storage?.length ?? 0 }, (_, index) =>
      storage!.key(index),
    ).filter((key): key is string => key?.startsWith(prefix) === true);
    for (const key of journalKeys) {
      const owner = key.slice(0, key.lastIndexOf("/"));
      if (liveJournals.has(owner)) continue;
      const recover = () => {
        const source = storage!.getItem(key);
        if (source === null) return;
        const recovered = decode(source);
        if (recovered.lifetime !== input.lifetime) return;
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
        if (current?.receipt === recovered.receipt) storage!.removeItem(key);
        else if ((current?.receipt ?? null) === recovered.parent) {
          drafts[recovered.key] = recovered;
          pending.add(recovered.key);
          try {
            storage!.setItem(journalKey(recovered.key), encode(recovered));
            storage!.removeItem(key);
          } catch {
            (recoveredJournals[recovered.key] ??= []).push(key);
            error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
          }
        } else {
          blocked = true;
          error = "A draft changed in another tab. Download your unsaved edits, then reopen.";
        }
      };
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      if (locks) await withUnownedJournal(owner, recover);
      else recover();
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
    for (const draft of Object.values(drafts)) inspectBase(draft);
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
                content:
                  entry.content instanceof Uint8Array ? entry.content.slice() : entry.content,
              };
              drafts[entry.key] = draft;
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
                })),
              );
            }
            if (!hadLocalEdits && transferred.future.length) {
              future.push(
                ...transferred.future.map((step) => ({
                  before: cloneChanges(step.before),
                  after: cloneChanges(step.after),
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
    if ((pending.size || pendingRetirement !== undefined) && !blocked && !disposed)
      timer = setTimeout(() => {
        void flush().catch(() => {});
      }, input.delay ?? 250);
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
  function stage(changes: readonly ProjectChange[]): void {
    checkWriter();
    for (const { key } of changes) checkProjectDocumentKey(key);
    for (const { key, content } of changes) {
      const draft: PartDraft = {
        projectId: `${manifest}/${key}`,
        format: "monotio.agi.part-draft",
        version: 1,
        key,
        lifetime: input.lifetime,
        receipt: crypto.randomUUID(),
        parent: receipts[key] ?? null,
        baseImage: input.currentImage?.(),
        content: content instanceof Uint8Array ? content.slice() : content,
      };
      drafts[key] = draft;
      localKeys.add(key);
      pending.add(key);
      try {
        storage?.setItem(journalKey(key), encode(draft));
      } catch {
        error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
      }
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      void flush().catch(() => {});
    }, input.delay ?? 250);
  }
  function record(changes: readonly ProjectChange[], groupTyping = false): void {
    if (changes.length === 0) return;
    const inherited =
      !settledReady && input.transferFrom !== undefined && !input.transferFrom.isBlocked()
        ? new Map(input.transferFrom.changes().map((change) => [change.key, change.content]))
        : undefined;
    const before = changes.map(({ key }) => {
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
    const key = changes.length === 1 ? changes[0]!.key : undefined;
    const merge =
      groupTyping &&
      key !== undefined &&
      (key === "notes" || key.startsWith("logic:")) &&
      typing === key &&
      future.length === 0;
    stage(changes);
    creatorEditVersion++;
    const after = changes.map(({ key }) => ({ key, content: drafts[key]!.content }));
    if (merge && past.length) past[past.length - 1]!.after = after;
    else past.push({ before, after });
    typing = groupTyping ? key : undefined;
    future.length = 0;
    notify();
  }
  function clear(expectedEditVersion = creatorEditVersion): Promise<void> {
    if (expectedEditVersion !== creatorEditVersion) return Promise.resolve();
    clearTimeout(timer);
    const result = tail.then(async () => {
      await ready;
      if (expectedEditVersion !== creatorEditVersion) return;
      checkWriter();
      const cleared = await updateBodyRecords<PartDraft[] | undefined>(
        manifest,
        (raw) => ({
          reads: Object.keys(drafts).map((key) => `${manifest}/${key}`),
          complete(records) {
            checkWriter();
            if (expectedEditVersion !== creatorEditVersion) return { result: undefined };
            const entries = Object.values(drafts);
            for (const { key } of entries)
              if (readDraft(records.get(`${manifest}/${key}`))?.receipt !== receipts[key])
                throw new Error("A draft changed in another tab. Reopen before discarding.");
            const remaining = readKeys(raw).filter((key) => !Object.hasOwn(drafts, key));
            return {
              result: entries,
              deletes: entries.map(({ key }) => `${manifest}/${key}`),
              puts: [
                {
                  projectId: manifest,
                  format: "monotio.agi.part-drafts",
                  version: 1,
                  keys: remaining,
                },
              ],
            };
          },
        }),
        historyLifetimeGuard(input.projectId, input.lifetime),
      );
      if (cleared === undefined) return;
      const editedDuringCommit = expectedEditVersion !== creatorEditVersion;
      for (const { key, receipt } of cleared) {
        delete receipts[key];
        const latest = drafts[key];
        if (editedDuringCommit && latest !== undefined && latest.receipt !== receipt) {
          // A newer journal now follows a deleted receipt. Keep it recoverable
          // even if the editor closes before its queued write starts.
          const draft = { ...latest, parent: null };
          drafts[key] = draft;
          try {
            storage?.setItem(journalKey(key), encode(draft));
          } catch {
            error = "Browser storage could not keep a recovery copy. Retry saving before closing.";
            continue;
          }
        } else {
          delete drafts[key];
          pending.delete(key);
          storage?.removeItem(journalKey(key));
        }
        for (const old of recoveredJournals[key] ?? []) storage?.removeItem(old);
        delete recoveredJournals[key];
      }
      if (!editedDuringCommit) {
        past.length = 0;
        typing = undefined;
        future.length = 0;
        error = "";
        blocked = false;
        pendingRetirement?.previous.dispose();
        pendingRetirement = undefined;
      }
      notify();
    });
    tail = result.catch(() => {});
    return result;
  }
  return {
    ready,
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
        entries: Object.values(drafts).map((draft) => ({
          key: draft.key,
          draftReceipt: draft.receipt,
          storedReceipt: receipts[draft.key] ?? null,
          content: draft.content instanceof Uint8Array ? draft.content.slice() : draft.content,
          baseImage: draft.baseImage,
        })),
        past: past.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
        future: future.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
      };
    },
    async snapshotForTransfer(): Promise<TransferredPartDraftSnapshot> {
      clearTimeout(timer);
      await ready;
      await tail;
      if (blocked) return { blocked: true, entries: [], past: [], future: [] };
      return {
        blocked: false,
        entries: Object.values(drafts).map((draft) => ({
          key: draft.key,
          draftReceipt: draft.receipt,
          storedReceipt: receipts[draft.key] ?? null,
          content: draft.content instanceof Uint8Array ? draft.content.slice() : draft.content,
          baseImage: draft.baseImage,
        })),
        past: past.map((step) => ({
          before: cloneChanges(step.before),
          after: cloneChanges(step.after),
        })),
        future: future.map((step) => ({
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
      stage(edit.before);
      creatorEditVersion++;
      typing = undefined;
      past.pop();
      future.push(edit);
      notify();
      return true;
    },
    redo(): boolean {
      const edit = future.at(-1);
      if (!edit) return false;
      stage(edit.after);
      creatorEditVersion++;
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
      return Object.values(drafts).map(({ key, content }) => ({ key, content }));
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
      stage(changes);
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
        pending: pending.size > 0 || pendingRetirement !== undefined,
        error,
        canUndo: past.length > 0,
        canRedo: future.length > 0,
      };
    },
    flush,
    /** Capture immediately before Update. Storage acknowledgements and system rebases keep this version. */
    editVersion(): number {
      return creatorEditVersion;
    },
    clear,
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
