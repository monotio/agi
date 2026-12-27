/** Save-journal persistence, Web Locks ownership and catalog-fork handoff for one session. */
import { createAuthoringState } from "../../../src/authoring/authoringState.ts";
import {
  AUTHORING_CONVENTIONS_VERSION,
  type projectConventions,
} from "../../../src/authoring/projectConventions.ts";
import { sameProjectContent, type ProjectChange } from "../../../src/authoring/projectContent.ts";
import type { ProjectHistory } from "../../../src/authoring/projectHistory.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { writeProjectWorkspace } from "../../../src/authoring/projectWorkspace.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import { requireProjectId, type GameIdentity, type ProjectId } from "../../../src/gameIdentity.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import type { PreviewUpdateOutcome } from "../worker/workerProtocol.ts";
import { projectCommitLibrary } from "./gameMetadata.ts";
import type {
  authoringFingerprint,
  commitProject,
  ProjectCommitRequest,
  ProjectCommitReceipt,
} from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";
import { createProjectAutosave } from "./projectAutosave.ts";
import { captureProjectJournal, type ProjectJournalCapture } from "./projectJournalCapture.ts";
import type { ProjectJournalOperation } from "./projectJournalReplay.ts";
import {
  claimProjectSaveJournal,
  decodeProjectSaveJournal,
  hasUnresolvedProjectSaveJournal,
  markProjectSaveRecovery,
  projectSaveJournalKey,
  rebaseProjectJournalSuccessor,
  writeProjectSaveJournal,
  type JournalEntry,
} from "./projectSaveJournal.ts";
import {
  updateAcceptedSourceClaims,
  type inspectEditableProject,
} from "./projectWorkspaceSource.ts";

export type ProjectSessionWriteBlock = "stale" | "removed" | "yielded";
export interface ProjectSessionStorage {
  readonly commit: typeof commitProject;
  readonly fingerprint: typeof authoringFingerprint;
}
interface SessionSave {
  readonly snapshot: ProjectSnapshot;
  readonly documentOnly?: boolean;
  readonly automatic?: boolean;
  skipped?: true;
  readonly data: ProjectCommitRequest["data"];
  request?: ProjectCommitRequest;
  attempted?: boolean;
  acknowledged?: true;
  rebased?: true;
  persisted?: { readonly key: string; readonly hash: string };
  operation: number;
  journal?: ProjectJournalCapture;
}
type JournalPersistResult =
  | { readonly status: "written"; readonly count: number }
  | { readonly status: "empty" }
  | {
      readonly status: "skipped";
      readonly reason: "custom-write" | "disposed" | "blocked" | "unready";
    }
  | { readonly status: "failed"; readonly error: Error };
type ObservedJournal =
  | { readonly status: "absent" }
  | { readonly status: "present"; readonly raw: string }
  | { readonly status: "unknown" };
interface RetainedJournal {
  readonly key: string;
  readonly raw: string | undefined;
  readonly release: () => void;
}

export function createProjectSessionJournal(input: {
  /** The session's mutable opened data; `baseData` is the untouched input body. */
  readonly data: CachedGameData;
  readonly baseData: CachedGameData;
  readonly openedProjectId: ProjectId;
  readonly initialSnapshot: ProjectSnapshot;
  readonly storage: ProjectSessionStorage;
  readonly openedAt: number;
  readonly lifetime: string;
  readonly runToken: string;
  readonly forkParent?: GameIdentity | undefined;
  readonly write?: ((request: ProjectCommitRequest) => Promise<ProjectCommitReceipt>) | undefined;
  readonly publish?:
    | ((
        snapshot: ProjectSnapshot,
        data: ProjectCommitRequest["data"],
        outcome?: PreviewUpdateOutcome,
        nativeInstalled?: boolean,
        documentOnly?: boolean,
      ) => void)
    | undefined;
  readonly planChanged?: ((snapshot: Record<string, unknown>) => void) | undefined;
  readonly forked?:
    | ((data: CachedGameData, lifetime: string, documentOnly?: boolean) => void | Promise<void>)
    | undefined;
  readonly saved?:
    | ((
        data: ProjectCommitRequest["data"],
        lifetime: string,
        generation: number,
        documentOnly?: boolean,
      ) => void)
    | undefined;
  readonly history: ProjectHistory;
  readonly inspection: ReturnType<typeof inspectEditableProject>;
  readonly viewRebuilds: ReturnType<typeof inspectEditableProject>["viewRebuilds"];
  readonly conventions: ReturnType<typeof projectConventions>;
  readonly updateChanges: readonly ProjectChange[];
  readonly versions: (snapshot: ProjectSnapshot) => {
    key: string;
    version: number;
  }[];
  readonly current: () => boolean;
  readonly isDisposed: () => boolean;
  readonly queueDepth: () => number;
  readonly notify: () => void;
  readonly disposePartDrafts: () => void;
  readonly adoptPartDraftsOnFork: () => void;
  readonly owner: (projectId: ProjectId) => unknown;
  readonly ownerIsSelf: (projectId: ProjectId) => boolean;
  readonly setOwner: (projectId: ProjectId) => void;
  readonly deleteOwnerIfSelf: (projectId: ProjectId) => void;
}) {
  const {
    data,
    storage,
    openedAt,
    history,
    inspection,
    viewRebuilds,
    conventions,
    versions,
    current,
    notify,
    disposePartDrafts,
    adoptPartDraftsOnFork,
  } = input;
  const initialBuild = input.initialSnapshot.lastAdmissibleBuild!;
  let planVersion = input.initialSnapshot.version("world");
  let expected: NonNullable<ProjectCommitRequest["expected"]> = {
    projectId: data.projectId,
    lifetime: input.lifetime,
    generation: data.generation ?? 0,
    revision: computeResourceRevision(data.files),
    authoring: storage.fingerprint(data.authoringState, data.workspace),
    buildId: initialBuild.identity.buildId,
  };
  let forkId: CachedGameData["projectId"] | undefined;
  let writeBlock: ProjectSessionWriteBlock | undefined;
  let serial = 0;
  let sourceClaimBase = inspection.documents;
  let updatePending = input.updateChanges.length > 0;
  let sourceClaimsNeedCapture =
    storage.fingerprint(data.authoringState, data.workspace) !==
    storage.fingerprint(
      updateAcceptedSourceClaims(
        data.authoringState,
        inspection.documents,
        initialBuild.documents(),
        inspection.profileId,
      ),
      data.workspace,
    );
  function automaticWritesAllowed() {
    try {
      return (
        typeof localStorage === "undefined" ||
        !hasUnresolvedProjectSaveJournal(localStorage, input.openedProjectId, journalKey)
      );
    } catch {
      // Unreadable storage cannot establish that recovery has no pending base.
      return false;
    }
  }
  let journalBase = structuredClone(input.baseData);
  let journalExpected = { ...expected };
  let journalImage = initialBuild.documentId;
  let operationBase = 0;
  let operationSerial = 0;
  let operations: { index: number; operation: ProjectJournalOperation }[] = [];
  function recordOperation(operation: ProjectJournalOperation) {
    operations.push({ index: ++operationSerial, operation });
  }
  let journalFrame: number | undefined;
  let journalKey = projectSaveJournalKey(data.projectId, input.runToken);
  let releaseJournal = claimProjectSaveJournal(journalKey);
  let pendingJournal:
    | { readonly key: string; readonly ownership: ReturnType<typeof claimProjectSaveJournal> }
    | undefined;
  const retainedJournals: RetainedJournal[] = [];
  let unacknowledgedAttempted: SessionSave | undefined;
  let journalReady = input.write !== undefined;
  let locksUnavailable = false;
  const ready =
    input.write !== undefined
      ? Promise.resolve(true)
      : releaseJournal.ready.then((held) => {
          if (input.isDisposed()) return false;
          journalReady = held;
          if (!held) {
            locksUnavailable = true;
            stopWrites();
          }
          return held;
        });
  function readObservedJournal(key: string): ObservedJournal {
    if (typeof localStorage === "undefined") return { status: "unknown" };
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? { status: "absent" } : { status: "present", raw };
    } catch {
      return { status: "unknown" };
    }
  }
  function releaseRetainedJournals(removeObserved = false): void {
    let firstError: unknown;
    while (retainedJournals.length > 0) {
      const retained = retainedJournals.pop()!;
      if (removeObserved && typeof localStorage !== "undefined") {
        try {
          if (retained.raw === undefined) {
            if (localStorage.getItem(retained.key) !== null) localStorage.removeItem(retained.key);
          } else if (localStorage.getItem(retained.key) === retained.raw) {
            localStorage.removeItem(retained.key);
          }
        } catch (error) {
          firstError ??= error;
        }
      }
      retained.release();
    }
    if (firstError !== undefined) throw firstError;
  }
  function retireRetainedJournals(): void {
    if (typeof localStorage === "undefined" || retainedJournals.length === 0) return;
    for (let index = retainedJournals.length - 1; index >= 0; index--) {
      const retained = retainedJournals[index]!;
      try {
        const currentRaw = localStorage.getItem(retained.key);
        if (currentRaw !== null && (retained.raw === undefined || currentRaw === retained.raw))
          localStorage.removeItem(retained.key);
      } catch {
        continue;
      }
      retained.release();
      retainedJournals.splice(index, 1);
    }
  }
  function isPendingFork(): boolean {
    return (
      (input.forkParent !== undefined && (forkId === undefined || data.projectId !== forkId)) ||
      data.library?.source === "catalog"
    );
  }
  function requestFor(capture: SessionSave): ProjectCommitRequest {
    if (capture.request !== undefined) return capture.request;
    const fork = isPendingFork();
    if (fork) forkId ??= requireProjectId(`remix-${crypto.randomUUID()}`);
    const revision = capture.snapshot.lastAdmissibleBuild!.identity.revision;
    const postFork = forkId !== undefined && data.projectId === forkId;
    const {
      catalog: _catalog,
      preview: _preview,
      ...forkMeta
    } = capture.data.library ?? {
      version: 1 as const,
      revision,
      source: "remix" as const,
      validation: { status: "unverified" as const, message: "Ready to check." },
    };
    const forkedLibrary = fork
      ? projectCommitLibrary(
          {
            ...forkMeta,
            source: "remix",
            parent: input.forkParent ?? { project: data.projectId, revision: expected.revision },
          },
          { revision, source: "zip" },
        )
      : undefined;
    const saving = {
      ...capture.data,
      projectId: forkId ?? data.projectId,
      ...(fork
        ? {
            title: `${data.title} Remix`,
            imported: true,
            roomGeneration: capture.data.roomGeneration === true,
            library: forkedLibrary,
          }
        : {
            title: data.title,
            ...(postFork
              ? { imported: true, roomGeneration: capture.data.roomGeneration === true }
              : {}),
            library: projectCommitLibrary(data.library, {
              revision,
              source: postFork || capture.data.imported ? "zip" : "authored",
            }),
          }),
    };
    capture.request ??= {
      projectId: saving.projectId,
      workspaceId: `session-${input.lifetime}`,
      commitId: `edit-${input.runToken}-${++serial}`,
      expected: fork ? null : { ...expected },
      buildId: capture.snapshot.lastAdmissibleBuild!.identity.buildId,
      documents: versions(capture.snapshot),
      data: saving,
    };
    return capture.request;
  }
  function cancelScheduledJournal(): void {
    if (journalFrame === undefined) return;
    if (typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(journalFrame);
    else clearTimeout(journalFrame);
    journalFrame = undefined;
  }
  function persistPending(): JournalPersistResult {
    cancelScheduledJournal();
    if (input.write !== undefined) return { status: "skipped", reason: "custom-write" };
    if (input.isDisposed()) return { status: "skipped", reason: "disposed" };
    if (writeBlock !== undefined) return { status: "skipped", reason: "blocked" };
    if (!journalReady) return { status: "skipped", reason: "unready" };
    try {
      if (typeof localStorage === "undefined") throw new Error("Browser storage is unavailable.");
      const active = autosave
        .captures()
        .filter((capture) => !capture.acknowledged && !capture.skipped);
      const captures =
        unacknowledgedAttempted !== undefined &&
        !unacknowledgedAttempted.acknowledged &&
        !unacknowledgedAttempted.skipped &&
        !active.includes(unacknowledgedAttempted)
          ? [unacknowledgedAttempted, ...active]
          : active;
      const entries = captures.map((capture, index) => {
        const predecessor = index > 0 ? requestFor(captures[index - 1]!).data : undefined;
        if (capture.journal === undefined || (!capture.attempted && !capture.rebased))
          capture.journal = captureProjectJournal({
            request: requestFor(capture),
            base: journalBase,
            ...(predecessor === undefined ? {} : { predecessor }),
            expected: journalExpected,
            openedAt,
            baseImage: journalImage,
            image: capture.snapshot.lastAdmissibleBuild!.documentId,
            operations: operations
              .filter(({ index }) => index > operationBase && index <= capture.operation)
              .map(({ operation }) => operation),
          });
        return {
          capture: capture.journal,
          attempted: capture.attempted === true,
          ...(capture.automatic ? { automatic: true } : {}),
        };
      });
      writeProjectSaveJournal(localStorage, journalKey, entries);
      for (const capture of captures)
        if (capture.journal !== undefined)
          capture.persisted = { key: journalKey, hash: capture.journal.hash };
      retireRetainedJournals();
      return entries.length === 0
        ? { status: "empty" }
        : { status: "written", count: entries.length };
    } catch {
      // The previous accepted capture remains until its durable acknowledgement.
      return {
        status: "failed",
        error: new Error(
          "Browser recovery storage could not keep this edit. Keep this tab open until Saved.",
        ),
      };
    }
  }
  /** Keep a copy for a page that closes. When the browser refuses one, the save starts at once. */
  function keepPending() {
    if (persistPending().status === "failed" && autosave.status().state === "pending")
      void autosave.flush();
  }
  function scheduleJournal() {
    if (
      input.write !== undefined ||
      input.isDisposed() ||
      writeBlock !== undefined ||
      !journalReady ||
      typeof localStorage === "undefined" ||
      journalFrame !== undefined
    )
      return;
    journalFrame =
      typeof requestAnimationFrame === "undefined"
        ? (setTimeout(keepPending, 0) as unknown as number)
        : requestAnimationFrame(keepPending);
  }
  function hiddenJournal() {
    if (document.visibilityState === "hidden") keepPending();
  }
  if (input.write === undefined && typeof addEventListener !== "undefined") {
    addEventListener("pagehide", keepPending);
    document.addEventListener("visibilitychange", hiddenJournal);
  }
  const autosave = createProjectAutosave<SessionSave, ProjectCommitReceipt | undefined>({
    current,
    write: async (capture) => {
      if (input.write === undefined && !(await releaseJournal.ready))
        throw new Error("Editing needs Web Locks. Download this project.");
      if (writeBlock !== undefined || input.isDisposed()) throw new Error(saveStatus().message);
      requestFor(capture);
      if (!capture.attempted) {
        if (capture.rebased && capture.journal !== undefined) {
          capture.request = {
            ...capture.request!,
            expected: { ...expected },
          };
          capture.attempted = true;
          unacknowledgedAttempted = capture;
          persistPending();
        } else {
          const fork = isPendingFork();
          capture.request = {
            ...capture.request!,
            expected: fork ? null : { ...expected },
            data: {
              ...capture.request!.data,
              library: projectCommitLibrary(fork ? capture.request!.data.library : data.library, {
                revision: capture.snapshot.lastAdmissibleBuild!.identity.revision,
                source: capture.request!.data.imported ? "zip" : "authored",
              }),
            },
          };
          capture.attempted = true;
          unacknowledgedAttempted = capture;
          delete capture.journal;
          delete capture.persisted;
          persistPending();
        }
      }
      return input.write === undefined
        ? (
            await storage.commit(
              capture.request!,
              capture.journal?.hash,
              capture.automatic ? { ownJournalKey: journalKey } : undefined,
            )
          )?.receipt
        : input.write(capture.request!);
    },
    saved: async (receipt, capture) => {
      if (receipt === undefined) {
        // Do not leave a skipped automatic write for recovery to replay later.
        // Stored conventions stay pending, so the next open retries the update.
        capture.skipped = true;
        if (unacknowledgedAttempted === capture) unacknowledgedAttempted = undefined;
        persistPending();
        return;
      }
      if (!current() || writeBlock !== undefined) return;
      const forked = receipt.saved.projectId !== data.projectId;
      let nextKey: string | undefined;
      let nextLock: ReturnType<typeof claimProjectSaveJournal> | undefined;
      if (forked) {
        const forkedData: CachedGameData = structuredClone({
          ...data,
          ...capture.request!.data,
          projectId: receipt.saved.projectId,
          generation: receipt.saved.generation,
        });
        if (input.write === undefined) {
          nextKey = projectSaveJournalKey(receipt.saved.projectId, input.runToken);
          nextLock = claimProjectSaveJournal(nextKey);
          pendingJournal = { key: nextKey, ownership: nextLock };
          let held: boolean;
          try {
            held = await nextLock.ready;
          } catch {
            held = false;
          }
          if (!current() || writeBlock !== undefined) {
            if (pendingJournal?.ownership === nextLock) pendingJournal = undefined;
            nextLock.release();
            return;
          }
          if (!held) {
            if (pendingJournal?.ownership === nextLock) pendingJournal = undefined;
            nextLock.release();
            persistPending();
            locksUnavailable = true;
            stopWrites();
            return;
          }
        }
        try {
          await input.forked?.(forkedData, receipt.saved.lifetime, capture.documentOnly);
        } catch (error) {
          if (nextLock !== undefined) {
            if (pendingJournal?.ownership === nextLock) pendingJournal = undefined;
            nextLock.release();
          }
          throw error;
        }
        if (!current() || writeBlock !== undefined) {
          if (nextLock !== undefined) {
            if (pendingJournal?.ownership === nextLock) pendingJournal = undefined;
            nextLock.release();
          }
          return;
        }
        const existingDestination = input.owner(receipt.saved.projectId);
        if (existingDestination !== undefined && !input.ownerIsSelf(receipt.saved.projectId)) {
          const hasSuccessor =
            input.queueDepth() > 0 ||
            autosave
              .captures()
              .some(
                (candidate) =>
                  candidate !== capture && !candidate.acknowledged && !candidate.skipped,
              );
          if (nextLock !== undefined) {
            if (pendingJournal?.ownership === nextLock) pendingJournal = undefined;
            nextLock.release();
          }
          if (!hasSuccessor) {
            // The fork commit is already durable and nothing else is unsaved.
            // Retire the source journal cleanly and yield without claiming unsaved edits.
            capture.acknowledged = true;
            if (unacknowledgedAttempted === capture) unacknowledgedAttempted = undefined;
            if (input.write === undefined && journalReady) persistPending();
            writeBlock = "yielded";
            disposePartDrafts();
            cancelScheduledJournal();
            autosave.stop();
            releaseJournal.release();
            releaseRetainedJournals();
            input.deleteOwnerIfSelf(data.projectId);
            notify();
            return;
          }
          stopWrites("stale");
          return;
        }
      }
      const oldProjectId = data.projectId;
      const oldKey = journalKey;
      const oldRelease = releaseJournal.release;
      let previousJournal:
        | { readonly key: string; readonly observed: ObservedJournal; readonly release: () => void }
        | undefined;
      if (forked && input.write === undefined && nextKey !== undefined && nextLock !== undefined) {
        const successor = autosave
          .captures()
          .find(
            (candidate) => candidate !== capture && !candidate.acknowledged && !candidate.skipped,
          );
        let observedOld = readObservedJournal(oldKey);
        if (successor !== undefined && !successor.attempted) {
          let oldMatchesSuccessor =
            observedOld.status === "present" &&
            successor.journal !== undefined &&
            successor.persisted?.key === oldKey &&
            successor.persisted.hash === successor.journal.hash;
          if (oldMatchesSuccessor && observedOld.status === "present") {
            try {
              const decoded = decodeProjectSaveJournal(observedOld.raw);
              oldMatchesSuccessor = decoded.some(
                (entry) =>
                  !entry.attempted &&
                  entry.capture?.identity.commitId === successor.request?.commitId &&
                  entry.capture?.hash === successor.journal?.hash,
              );
            } catch {
              oldMatchesSuccessor = false;
            }
          }
          if (!oldMatchesSuccessor) {
            persistPending();
            observedOld = readObservedJournal(oldKey);
          }
          if (successor.journal !== undefined && capture.journal !== undefined) {
            const rebasedEntry: JournalEntry = {
              capture: successor.journal,
              attempted: false,
              ...(successor.automatic ? { automatic: true } : {}),
            };
            rebaseProjectJournalSuccessor(
              { capture: capture.journal, attempted: true },
              rebasedEntry,
              receipt,
              journalBase,
            );
            if (rebasedEntry.capture !== undefined) {
              successor.journal = rebasedEntry.capture;
              successor.rebased = true;
            }
            if (successor.request !== undefined)
              successor.request = { ...successor.request, expected: { ...receipt.saved } };
          }
        }
        previousJournal = { key: oldKey, observed: observedOld, release: oldRelease };
      }
      if (forked) {
        input.deleteOwnerIfSelf(oldProjectId);
        // Apply only receipt-owned identity and storage fields; keep newer
        // mutable session settings such as roomGeneration, chats and references.
        data.projectId = receipt.saved.projectId;
        data.title = capture.request!.data.title;
        data.imported = capture.request!.data.imported;
        data.roomGeneration = data.roomGeneration === true;
        if (capture.request!.data.authoringState !== undefined)
          data.authoringState = capture.request!.data.authoringState;
        sourceClaimBase = capture.snapshot.lastAdmissibleBuild!.documents();
        input.setOwner(data.projectId);
      }
      data.generation = receipt.saved.generation;
      data.library = capture.request!.data.library;
      expected = { ...receipt.saved };
      journalExpected = { ...receipt.saved };
      journalImage = capture.snapshot.lastAdmissibleBuild!.documentId;
      journalBase = {
        ...capture.request!.data,
        projectId: receipt.saved.projectId,
        authoredAt: "",
        generation: receipt.saved.generation,
      };
      operationBase = capture.operation;
      operations = operations.filter(({ index }) => index > operationBase);
      capture.acknowledged = true;
      if (unacknowledgedAttempted === capture) unacknowledgedAttempted = undefined;
      if (previousJournal !== undefined && nextKey !== undefined && nextLock !== undefined) {
        pendingJournal = undefined;
        journalKey = nextKey;
        releaseJournal = nextLock;
        journalReady = true;
      }
      const persistResult: JournalPersistResult = persistPending();
      if (previousJournal !== undefined) {
        if (persistResult.status === "written" || persistResult.status === "empty") {
          if (previousJournal.observed.status === "absent") {
            previousJournal.release();
          } else if (previousJournal.observed.status === "unknown") {
            retainedJournals.push({
              key: previousJournal.key,
              raw: undefined,
              release: previousJournal.release,
            });
          } else {
            let retired = false;
            try {
              if (
                typeof localStorage !== "undefined" &&
                localStorage.getItem(previousJournal.key) === previousJournal.observed.raw
              )
                localStorage.removeItem(previousJournal.key);
              retired = true;
            } catch {
              retainedJournals.push({
                key: previousJournal.key,
                raw: previousJournal.observed.raw,
                release: previousJournal.release,
              });
            }
            if (retired) previousJournal.release();
          }
        } else if (previousJournal.observed.status === "absent") {
          previousJournal.release();
        } else {
          retainedJournals.push({
            key: previousJournal.key,
            raw:
              previousJournal.observed.status === "present"
                ? previousJournal.observed.raw
                : undefined,
            release: previousJournal.release,
          });
        }
      }
      if (forked) adoptPartDraftsOnFork();
      if (current() && writeBlock === undefined)
        input.saved?.(
          capture.request!.data,
          receipt.saved.lifetime,
          receipt.saved.generation,
          capture.documentOnly,
        );
    },
    conflict(error) {
      if (
        !(error instanceof Error) ||
        !["ConcurrencyConflictError", "ProjectDeletedError", "StaleAuthoringError"].includes(
          error.name,
        )
      )
        return false;
      stopWrites(error.name === "ProjectDeletedError" ? "removed" : "stale");
      return true;
    },
    changed() {
      scheduleJournal();
      notify();
    },
  });
  function captureSave(
    snapshot: ProjectSnapshot,
    outcome?: PreviewUpdateOutcome,
    nativeInstalled = false,
    save = true,
    documentOnly = false,
    automatic = false,
  ) {
    const image = snapshot.lastAdmissibleBuild!;
    const documents = image.documents();
    // The plan can move on while errors keep the last playable LOGIC and bindings.
    const world = snapshot.read("world")?.content;
    const acceptedState = updateAcceptedSourceClaims(
      data.authoringState,
      sourceClaimBase,
      documents,
      inspection.profileId,
    );
    let authoringState = acceptedState === undefined ? undefined : { ...acceptedState };
    if (typeof world === "string" || authoringState?.["authoring"]) {
      authoringState ??= {};
      authoringState["authoring"] = {
        ...(authoringState["authoring"] as Record<string, unknown> | undefined),
        version: 1,
        bindings: JSON.parse((documents["bindings"] as string | undefined) ?? "{}"),
        world: typeof world === "string" ? JSON.parse(world) : createAuthoringState().world,
      };
    }
    if (authoringState !== undefined) delete authoringState["pendingViewRebuilds"];
    // Pending sources travel beside the native-byte workspace, which must still
    // match its History cursor. Only the applied update activates these sources.
    const pendingViewRebuilds = Object.fromEntries(
      Object.entries({
        ...inspection.rejectedSources,
        ...(updatePending ? viewRebuilds : {}),
      }).filter(
        ([key, content]) =>
          /^view:\d+$/.test(key) &&
          typeof content === "string" &&
          inspection.documents[key] instanceof Uint8Array &&
          sameProjectContent(snapshot.read(key)?.content, inspection.documents[key]),
      ),
    );
    const savedAuthoringState = Object.keys(pendingViewRebuilds).length
      ? { ...authoringState, pendingViewRebuilds }
      : authoringState;
    const next = {
      ...data,
      ...(updatePending
        ? {}
        : { authoringConventions: { ...conventions, version: AUTHORING_CONVENTIONS_VERSION } }),
      ...(savedAuthoringState === undefined ? {} : { authoringState: savedAuthoringState }),
      files: Object.fromEntries(image.files()),
      library: projectCommitLibrary(data.library, {
        revision: image.identity.revision,
        source: data.imported ? "zip" : "authored",
      }),
      workspace: writeProjectWorkspace(snapshot.documents()),
      projectHistory: history.capturePortable(),
    };
    const tests = snapshot.read("tests")?.content;
    delete next.files["TESTS.JSON"];
    if (tests !== undefined)
      next.files["TESTS.JSON"] =
        typeof tests === "string" ? new TextEncoder().encode(tests) : tests.slice();
    if (next.files["WORDS.TOK"] !== undefined)
      next.words = parseWordsTok(next.files["WORDS.TOK"]).map(({ word, id }) => [word, id]);
    input.publish?.(snapshot, next, outcome, nativeInstalled, documentOnly);
    if (snapshot.version("world") !== planVersion) {
      planVersion = snapshot.version("world");
      input.planChanged?.({
        authoring: authoringState?.["authoring"] ?? createAuthoringState(),
        sources: authoringState?.["sources"],
      });
    }
    if (!save) return;
    sourceClaimsNeedCapture = false;
    autosave.enqueue({
      snapshot,
      documentOnly,
      automatic,
      data: next,
      operation: operationSerial,
    });
  }

  function noteAcceptedChanges(changes: readonly ProjectChange[]): void {
    if (
      updatePending &&
      input.updateChanges.every(({ key, content }) =>
        changes.some((change) => change.key === key && sameProjectContent(change.content, content)),
      )
    )
      updatePending = false;
  }
  function saveStatus() {
    const status = autosave.status();
    if (writeBlock !== undefined)
      return {
        ...status,
        state: "conflict" as const,
        message: locksUnavailable
          ? "Editing needs Web Locks. Download this project."
          : writeBlock === "removed"
            ? "This project was removed. Download your unsaved edits to keep them."
            : writeBlock === "yielded"
              ? "Opened in another tab. Reopen this game."
              : "Changed in another tab. Editing is paused. Download your unsaved edits, then reload.",
      };
    return input.queueDepth() > 0 && status.state === "saved"
      ? { ...status, state: "pending" as const }
      : status;
  }
  function stopWrites(reason: "stale" | "removed" = "stale") {
    if (writeBlock === undefined && reason === "stale") persistPending();
    writeBlock = reason;
    disposePartDrafts();
    cancelScheduledJournal();
    autosave.stop();
    if (reason === "stale" && input.write === undefined && typeof localStorage !== "undefined") {
      const message = saveStatus().message;
      try {
        markProjectSaveRecovery(localStorage, journalKey, message);
      } catch {
        /* Retain accepted bytes. */
      }
      for (const retained of retainedJournals) {
        try {
          const currentRaw = localStorage.getItem(retained.key);
          if (currentRaw !== null && (retained.raw === undefined || currentRaw === retained.raw))
            markProjectSaveRecovery(localStorage, retained.key, message, currentRaw);
        } catch {
          /* Retain accepted bytes. */
        }
      }
    }
    pendingJournal?.ownership.release();
    pendingJournal = undefined;
    releaseJournal.release();
    releaseRetainedJournals();
    notify();
  }
  function discard(): void {
    writeBlock ??= "stale";
    let failure: unknown;
    try {
      // An explicit discard retires this session's own journal while its lock
      // is still held, so a later open never recovers the discarded edits.
      if (input.write === undefined && journalReady && typeof localStorage !== "undefined")
        localStorage.removeItem(journalKey);
    } catch (error) {
      failure = error;
    }
    try {
      if (failure === undefined) releaseRetainedJournals(true);
    } catch (error) {
      failure = error;
    } finally {
      pendingJournal?.ownership.release();
      pendingJournal = undefined;
      autosave.dispose();
    }
    if (failure !== undefined) throw failure;
  }
  function dispose(beforeClose?: () => void): void {
    cancelScheduledJournal();
    persistPending();
    if (input.write === undefined && typeof removeEventListener !== "undefined") {
      removeEventListener("pagehide", keepPending);
      document.removeEventListener("visibilitychange", hiddenJournal);
    }
    beforeClose?.();
    autosave.dispose();
    pendingJournal?.ownership.release();
    pendingJournal = undefined;
    releaseJournal.release();
    releaseRetainedJournals();
  }
  return {
    ready,
    get expected() {
      return expected;
    },
    get forkId() {
      return forkId;
    },
    get writeBlock() {
      return writeBlock;
    },
    get sourceClaimsNeedCapture() {
      return sourceClaimsNeedCapture;
    },
    automaticWritesAllowed,
    recordOperation,
    noteAcceptedChanges,
    captureSave,
    cancelScheduledJournal,
    saveStatus,
    stopWrites,
    discard,
    dispose,
    captures: () => autosave.captures(),
    flush: () => autosave.flush(),
    persistenceState: () => autosave.status().state,
    status: () => autosave.status(),
  };
}
