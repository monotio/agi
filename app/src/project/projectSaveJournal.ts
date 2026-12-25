/** Accepted project captures recover interrupted storage acknowledgements. */
import type { ProjectId } from "../../../src/gameIdentity.ts";
import type {
  AutomaticProjectWrite,
  ProjectCommitRequest,
  ProjectCommitReceipt,
} from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";
import {
  encodeJournalValue,
  decodeJournalValue,
  rebaseMetadataPatch,
  type ProjectJournalCapture,
} from "./projectJournalCapture.ts";
import { sha256Hex } from "../../../src/crypto.ts";

export interface JournalEntry {
  request?: ProjectCommitRequest;
  capture?: ProjectJournalCapture;
  attempted: boolean;
  /** Recomputable updates keep their deferral policy across interrupted acknowledgment. */
  automatic?: boolean;
}
function entryIdentity(entry: JournalEntry): string {
  return entry.capture?.identity.commitId ?? entry.request!.commitId;
}
function entryProjectId(entry: JournalEntry): ProjectId {
  return entry.capture?.identity.projectId ?? entry.request!.projectId;
}
function readEntries(storage: Storage, key: string): JournalEntry[] {
  const raw = storage.getItem(key);
  if (raw === null) return [];
  return decodeProjectSaveJournal(raw);
}

/** A newer app wrote these pending edits. They stay as they are. */
export class UnsupportedJournalError extends Error {
  override name = "ProjectJournalDecodeError";
}

/** Read the same envelope from browser storage or a pending-edits download. */
export function decodeProjectSaveJournal(raw: string): JournalEntry[] {
  try {
    const journal = JSON.parse(raw) as { version: number; entries: unknown };
    if (journal.version !== 1 && journal.version !== 2)
      throw new UnsupportedJournalError("This pending project write version is not supported.");
    const entries = decodeJournalValue(journal.entries) as JournalEntry[];
    if (!Array.isArray(entries)) throw new Error("Invalid pending project writes.");
    return entries;
  } catch (cause) {
    if (cause instanceof DOMException || cause instanceof UnsupportedJournalError) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw Object.assign(new Error(`Invalid pending project write: ${message}`), {
      name: "ProjectJournalDecodeError",
    });
  }
}
const PREFIX = "monotio_agi.project-writes.";
const RECOVERY_PREFIX = "monotio_agi.project-recovery.";
export const PROJECT_SAVE_JOURNAL_EVENT = "project-save-journal";
function keyProject(key: string, prefix = PREFIX): ProjectId | undefined {
  if (!key.startsWith(prefix)) return undefined;
  // Worker owner tokens contain no dots; project IDs may contain them.
  const dot = key.lastIndexOf(".");
  if (dot <= prefix.length) return undefined;
  return key.slice(prefix.length, dot) as ProjectId;
}
function keyOwner(key: string, prefix = PREFIX): string | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const dot = key.lastIndexOf(".");
  if (dot <= prefix.length || dot === key.length - 1) return undefined;
  return key.slice(dot + 1);
}
function belongsToProject(key: string | null, project: ProjectId, prefix = PREFIX): key is string {
  if (key === null) return false;
  return keyProject(key, prefix) === project;
}
function changed(): void {
  if (typeof dispatchEvent !== "undefined") dispatchEvent(new Event(PROJECT_SAVE_JOURNAL_EVENT));
}
/** Capture candidates before removal starts. A replacement under the same key has its own bytes. */
export function observeProjectSaveJournals(storage: Storage, project: ProjectId) {
  const observed: { key: string; raw: string }[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!belongsToProject(key, project)) continue;
    const raw = storage.getItem(key);
    if (raw !== null) observed.push({ key, raw });
  }
  return observed;
}

/** Retire exact receipts only once their body has left and the writer's lock is available. */
export async function retireProjectSaveJournals(
  storage: Storage,
  project: ProjectId,
  lifetime: string,
  observed: readonly { key: string; raw: string }[],
): Promise<void> {
  for (const { key, raw } of observed) {
    if (!belongsToProject(key, project)) continue;
    let entries: JournalEntry[];
    try {
      entries = decodeProjectSaveJournal(raw);
    } catch {
      continue;
    }
    if (
      entries.length === 0 ||
      !entries.every((entry) => {
        const base = entry.capture?.base ?? entry.request?.expected;
        return base?.projectId === project && base.lifetime === lifetime;
      })
    )
      continue;
    await withUnownedJournal(key, () => {
      if (storage.getItem(key) !== raw) return;
      const marker = readRecoveryMarker(storage, key);
      storage.removeItem(key);
      if (marker?.raw === raw) {
        storage.removeItem(`${RECOVERY_PREFIX}${key.slice(PREFIX.length)}`);
        delete terminal[key];
      }
    });
  }
}

export function discardProjectSaveRecoveries(
  storage: Storage,
  project: ProjectId,
  observed: readonly { key: string; raw: string }[],
): void {
  for (const { key, raw } of observed) {
    if (!journalTargetsProject(storage, key, project)) continue;
    const recovered = readRecoveryMarker(storage, key);
    if (recovered === undefined || recovered.raw !== raw) continue;
    storage.removeItem(key);
    storage.removeItem(`${RECOVERY_PREFIX}${key.slice(PREFIX.length)}`);
    delete terminal[key];
  }
}
interface RecoveryMarker {
  version: 1;
  hash: string;
  reason: string;
}
const terminal: Record<string, RecoveryMarker> = {};
function readRecoveryMarker(
  storage: Storage,
  key: string,
): { marker: RecoveryMarker; raw: string } | undefined {
  try {
    const stored = storage.getItem(`${RECOVERY_PREFIX}${key.slice(PREFIX.length)}`);
    const marker = stored === null ? terminal[key] : (JSON.parse(stored) as RecoveryMarker);
    if (marker === undefined || marker.version !== 1 || typeof marker.hash !== "string")
      return undefined;
    const raw = storage.getItem(key);
    if (raw === null || marker.hash !== sha256Hex(new TextEncoder().encode(raw))) return undefined;
    return { marker, raw };
  } catch {
    // An unreadable marker grants no authority to suppress recovery.
    return undefined;
  }
}
function journalTargetsProject(storage: Storage, key: string, project: ProjectId): boolean {
  if (!key.startsWith(PREFIX)) return false;
  if (belongsToProject(key, project)) return true;
  const raw = storage.getItem(key);
  if (raw === null || !raw.includes(project)) return false;
  try {
    return decodeProjectSaveJournal(raw).some((entry) => entryProjectId(entry) === project);
  } catch {
    return false;
  }
}
function journalTargetProjects(storage: Storage, key: string): ProjectId[] {
  const raw = storage.getItem(key);
  if (raw === null) return [];
  try {
    return [...new Set(decodeProjectSaveJournal(raw).map(entryProjectId))];
  } catch {
    return [];
  }
}

/** Retained journals that could not be recovered automatically. */
export function readProjectSaveRecoveries(
  storage: Storage,
  project: ProjectId,
): { key: string; raw: string; reason: string }[] {
  const found: { key: string; raw: string; reason: string }[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key === null || !journalTargetsProject(storage, key, project)) continue;
    const recovered = readRecoveryMarker(storage, key);
    if (recovered !== undefined)
      found.push({ key, raw: recovered.raw, reason: recovered.marker.reason });
  }
  return found;
}

/** Automatic writes must leave unresolved recovery bases available for the next open. */
export function hasUnresolvedProjectSaveJournal(
  storage: Storage,
  project: ProjectId,
  ownKey?: string,
): boolean {
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (
      key !== null &&
      key !== ownKey &&
      key.startsWith(PREFIX) &&
      readRecoveryMarker(storage, key) === undefined &&
      journalTargetsProject(storage, key, project)
    )
      return true;
  }
  return false;
}

/** A backup omits any remaining accepted write, including one set aside for recovery. */
export function hasProjectSaveJournal(storage: Storage, project: ProjectId): boolean {
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== null && journalTargetsProject(storage, key, project)) return true;
  }
  return false;
}

/** Only deterministic refusals retire work; storage and module-load failures retry on open. */
function lastingFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    !(error instanceof DOMException) &&
    ["ProjectJournalDecodeError", "ProjectJournalRefusalError"].includes(error.name)
  );
}

const recovering = new Map<string, Promise<void>>();
const recoveringKeys = new Map<string, Promise<void>>();
const live = new Set<string>();
const releasing = new Map<string, Promise<void>>();

export function claimProjectSaveJournal(key: string): { ready: Promise<boolean>; release(): void } {
  let settle!: (held: boolean) => void;
  const ready = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  let release!: () => void;
  let released = false;
  let acquired = false;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) settle(false);
  const ownership = locks
    ?.request(key, () => {
      if (released) {
        settle(false);
        return;
      }
      acquired = true;
      live.add(key);
      settle(true);
      return held;
    })
    .catch(() => {
      settle(false);
    });
  return {
    ready,
    release() {
      if (released) return;
      released = true;
      settle(false);
      release();
      if (acquired) {
        acquired = false;
        live.delete(key);
        if (ownership) {
          releasing.set(key, ownership);
          void ownership.finally(() => {
            if (releasing.get(key) === ownership) releasing.delete(key);
          });
        }
      }
    },
  };
}

/** Run `recover` only while no page, this one included, owns the journal `key`. */
export async function withUnownedJournal(
  key: string,
  recover: () => Promise<void> | void,
): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return;
  await releasing.get(key);
  await locks.request(key, { ifAvailable: true }, async (lock) => {
    if (lock && !live.has(key)) await recover();
  });
}

export function projectSaveJournalKey(project: ProjectId, owner: string): string {
  return `${PREFIX}${project}.${owner}`;
}
export function writeProjectSaveJournal(
  storage: Storage,
  key: string,
  entries: readonly JournalEntry[],
): void {
  if (entries.length === 0) storage.removeItem(key);
  else {
    const raw = JSON.stringify({
      version: entries[0]?.capture === undefined ? 1 : 2,
      entries: encodeJournalValue(entries),
    });
    storage.setItem(key, raw);
  }
}

/** Surface accepted captures that could not be stored against their base. */
export function markProjectSaveRecovery(
  storage: Storage,
  key: string,
  reason: string,
  expectedRaw?: string,
): void {
  const raw = storage.getItem(key);
  if (raw === null || (expectedRaw !== undefined && raw !== expectedRaw)) return;
  const marker: RecoveryMarker = {
    version: 1,
    hash: sha256Hex(new TextEncoder().encode(raw)),
    reason,
  };
  terminal[key] = marker;
  try {
    storage.setItem(`${RECOVERY_PREFIX}${key.slice(PREFIX.length)}`, JSON.stringify(marker));
  } catch {
    // Keep the original journal and expose recovery on this page if storage is full.
  }
  changed();
}

/** An unattempted successor continues from its predecessor's exact saved image. */
export function rebaseProjectJournalSuccessor(
  entry: JournalEntry,
  successor: JournalEntry | undefined,
  previous: ProjectCommitReceipt | undefined,
  baseData?: CachedGameData,
): void {
  if (successor && !successor.attempted && previous !== undefined) {
    if (successor.capture !== undefined && entry.capture !== undefined) {
      const { hash: _hash, ...capture } = successor.capture;
      const next = {
        ...capture,
        base: previous.saved,
        baseImage: entry.capture.image,
        identity: { ...capture.identity, expected: previous.saved },
        metadata: rebaseMetadataPatch(entry.capture.metadata, capture.metadata, baseData),
        operations:
          capture.base.projectId === entry.capture.base.projectId &&
          capture.base.generation === entry.capture.base.generation &&
          capture.base.lifetime === entry.capture.base.lifetime
            ? capture.operations.slice(entry.capture.operations.length)
            : capture.operations,
      };
      successor.capture = {
        ...next,
        hash: sha256Hex(new TextEncoder().encode(JSON.stringify(encodeJournalValue(next)))),
      };
    } else successor.request = { ...successor.request!, expected: previous.saved };
  }
}

async function retireSupersededSourceJournals(
  storage: Storage,
  targetProject: ProjectId,
  ownerToken: string,
  destKey: string,
): Promise<void> {
  const candidates: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (
      key !== null &&
      key !== destKey &&
      key.startsWith(PREFIX) &&
      !belongsToProject(key, targetProject) &&
      keyOwner(key) === ownerToken &&
      !live.has(key) &&
      readRecoveryMarker(storage, key) === undefined
    )
      candidates.push(key);
  }
  for (const sourceKey of candidates) {
    await withUnownedJournal(sourceKey, () => {
      const entries = readEntries(storage, sourceKey);
      const remaining = entries.filter((entry) => entryProjectId(entry) !== targetProject);
      if (remaining.length !== entries.length)
        writeProjectSaveJournal(storage, sourceKey, remaining);
    });
  }
}

/** Replay exact attempted requests; only an unattempted successor takes its predecessor's receipt. */
export function resumeProjectSaveJournals(
  storage: Storage,
  project: ProjectId,
  write: (
    request: ProjectCommitRequest,
    journalHash?: string,
    automatic?: AutomaticProjectWrite,
  ) => Promise<{ receipt: ProjectCommitReceipt } | undefined>,
  rebuild?: (
    capture: ProjectJournalCapture,
    automatic?: AutomaticProjectWrite,
  ) => Promise<{ receipt: ProjectCommitReceipt; baseData?: CachedGameData } | undefined>,
): Promise<void> | undefined {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return undefined;
  const active = recovering.get(project);
  if (active) return active;
  const directKeys = new Set<string>();
  const crossProjectKeys = new Set<string>();
  const crossTargets = new Set<ProjectId>();
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (
        key === null ||
        !key.startsWith(PREFIX) ||
        live.has(key) ||
        readRecoveryMarker(storage, key) !== undefined ||
        !journalTargetsProject(storage, key, project)
      )
        continue;
      const own = keyProject(key);
      const targets = journalTargetProjects(storage, key);
      const foreignTargets = targets.filter((target) => target !== own);
      if (foreignTargets.length > 0) {
        crossProjectKeys.add(key);
        for (const target of foreignTargets) crossTargets.add(target);
      } else {
        directKeys.add(key);
      }
    }
    if (crossTargets.size > 0) {
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (
          key === null ||
          !key.startsWith(PREFIX) ||
          live.has(key) ||
          crossProjectKeys.has(key) ||
          readRecoveryMarker(storage, key) !== undefined
        )
          continue;
        const own = keyProject(key);
        if (own !== undefined && crossTargets.has(own)) directKeys.add(key);
      }
    }
  } catch (error) {
    return Promise.reject(error);
  }
  const orderedKeys = [...[...directKeys].sort(), ...[...crossProjectKeys].sort()];
  if (orderedKeys.length === 0) return undefined;
  const run = (async () => {
    for (const key of orderedKeys) {
      const pendingKey = recoveringKeys.get(key);
      if (pendingKey !== undefined) {
        await pendingKey;
        continue;
      }
      const isDirect = directKeys.has(key);
      const ownProject = keyProject(key);
      const ownToken = keyOwner(key);
      const recover = async () => {
        let entries = readEntries(storage, key);
        const observed = new Set(entries.map(entryIdentity));
        let previous: ProjectCommitReceipt | undefined;
        let committedTarget: ProjectId | undefined;
        while (entries.length > 0) {
          let previousBase: CachedGameData | undefined;
          const entry = entries[0]!;
          const beforeAttempt = structuredClone(entry);
          if (!entry.attempted && previous !== undefined && entry.request !== undefined)
            entry.request = { ...entry.request, expected: previous.saved };
          entry.attempted = true;
          const preparing = readEntries(storage, key);
          const preparingIndex = preparing.findIndex(
            (candidate) => entryIdentity(candidate) === entryIdentity(entry),
          );
          if (preparingIndex < 0) break;
          preparing[preparingIndex] = entry;
          writeProjectSaveJournal(storage, key, preparing);
          try {
            if (entry.capture !== undefined) {
              if (rebuild === undefined)
                throw Object.assign(new Error("Project journal recovery is unavailable."), {
                  name: "ProjectJournalRefusalError",
                });
              const rebuilt = await rebuild(
                entry.capture,
                entry.automatic ? { ownJournalKey: key } : undefined,
              );
              previous = rebuilt?.receipt;
              previousBase = rebuilt?.baseData;
            } else {
              previous = (
                await write(
                  entry.request!,
                  undefined,
                  entry.automatic ? { ownJournalKey: key } : undefined,
                )
              )?.receipt;
            }
            if (previous !== undefined) committedTarget = previous.saved.projectId;
          } catch (error) {
            if (
              error instanceof Error &&
              (error.name === "ProjectDeletedError" ||
                (entry.automatic && error.name === "ConcurrencyConflictError"))
            ) {
              // Another journal may have recovered first. An obsolete automatic
              // update is recomputed on open, never a creator recovery conflict.
              previous = undefined;
              const deletedProject =
                error.name === "ProjectDeletedError" ? entryProjectId(entry) : undefined;
              const current = readEntries(storage, key);
              const index = current.findIndex(
                (candidate) => entryIdentity(candidate) === entryIdentity(entry),
              );
              if (index < 0) break;
              if (deletedProject !== undefined) {
                // A deleted destination lifetime invalidates its observed dependent
                // chain while preserving any unobserved entries appended concurrently.
                const remaining = current.filter(
                  (candidate, candidateIndex) =>
                    candidateIndex !== index &&
                    !(
                      candidateIndex > index &&
                      observed.has(entryIdentity(candidate)) &&
                      entryProjectId(candidate) === deletedProject
                    ),
                );
                writeProjectSaveJournal(storage, key, remaining);
                entries = remaining.filter((candidate) => observed.has(entryIdentity(candidate)));
              } else {
                current.splice(index, 1);
                writeProjectSaveJournal(storage, key, current);
                entries = current.filter((candidate) => observed.has(entryIdentity(candidate)));
              }
              continue;
            }
            // Keep failed work exactly as it was before this attempt, including
            // any successor appended while recovery awaited the write.
            const current = readEntries(storage, key);
            const index = current.findIndex(
              (candidate) => entryIdentity(candidate) === entryIdentity(entry),
            );
            if (index >= 0) current[index] = beforeAttempt;
            writeProjectSaveJournal(storage, key, current);
            const conflict =
              error instanceof Error &&
              ["ConcurrencyConflictError", "ProjectExistsError"].includes(error.name);
            if (
              lastingFailure(error) ||
              (conflict && current.every((candidate) => observed.has(entryIdentity(candidate))))
            )
              markProjectSaveRecovery(
                storage,
                key,
                error instanceof Error ? error.message : String(error),
              );
            break;
          }
          const current = readEntries(storage, key);
          const index = current.findIndex(
            (candidate) => entryIdentity(candidate) === entryIdentity(entry),
          );
          if (index < 0) break;
          current.splice(index, 1);
          // Keep the successor's resolved base durable before dropping its predecessor.
          const successor = current[index];
          rebaseProjectJournalSuccessor(entry, successor, previous, previousBase);
          if (
            current.length === 0 &&
            isDirect &&
            committedTarget !== undefined &&
            committedTarget === ownProject &&
            ownToken !== undefined
          ) {
            // Retire superseded same-owner source journals before removing the
            // destination journal so a crash between the two replays safely.
            await retireSupersededSourceJournals(storage, committedTarget, ownToken, key);
          }
          writeProjectSaveJournal(storage, key, current);
          entries = current.filter((candidate) => observed.has(entryIdentity(candidate)));
        }
      };
      const keyRun = withUnownedJournal(key, async () => {
        try {
          await recover();
        } catch (error) {
          // Decoding, preparation and acknowledgement can fail too. A pending
          // journal must never prevent reading the last saved project body.
          try {
            if (lastingFailure(error))
              markProjectSaveRecovery(
                storage,
                key,
                error instanceof Error ? error.message : String(error),
              );
          } catch {
            // Storage itself may be unreadable; leave its bytes untouched.
          }
        }
      }).finally(() => {
        if (recoveringKeys.get(key) === keyRun) recoveringKeys.delete(key);
      });
      recoveringKeys.set(key, keyRun);
      await keyRun;
    }
  })().finally(() => recovering.delete(project));
  recovering.set(project, run);
  return run;
}
