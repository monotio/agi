import {
  AUTHORING_CONVENTIONS_VERSION,
  projectConventions,
  isLegacyAuthoredProject,
} from "../../../src/authoring/projectConventions.ts";
/** One editable model and immutable History for an opened project's lifetime. */
import { migrateAgentChats, readAgentChats, type AgentChats } from "../../../src/agent/chats.ts";
import { sameNonTestDocuments } from "../../../src/authoring/projectTestsMerge.ts";
import { parseGameTests } from "../../../src/agent/gameTestFormat.ts";
import { parseWordsTok } from "../../../src/logic/words.ts";
import {
  ProjectModel,
  type ProjectProposal,
  type ProjectSnapshot,
} from "../../../src/authoring/projectModel.ts";
import {
  ProjectHistory,
  type ProjectHistoryAction,
} from "../../../src/authoring/projectHistory.ts";
import { readProjectHistory } from "../../../src/authoring/projectHistoryCodec.ts";
import { migrateScriptSize } from "../../../src/authoring/scriptSizeMigration.ts";
import { projectCommitLibrary } from "./gameMetadata.ts";
import { sameWorldGameContent, copyWorldLaunches } from "./projectWorld.ts";
import { compileWorkingProjectImage } from "./projectWorkingImage.ts";
import {
  prepareProjectEdit,
  type PreparedProjectEdit,
  type ReviewedRenumbering,
} from "../../../src/authoring/projectEdit.ts";
import { projectRenumberingBetween } from "../../../src/authoring/projectRenumber.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import { prepareAndAdmitProjectEdit } from "./projectWritePipeline.ts";
import type { ProjectDocumentsCompile } from "../../../src/authoring/projectDocuments.ts";
import type { RoomLaunchRequest } from "../worker/roomLaunch.ts";
import type { ProjectCommitMetadata } from "../../../src/authoring/projectHistoryData.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../../src/authoring/projectWorkspace.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import { computeResourceRevision } from "../../../src/authoring/resourceRevision.ts";
import { requireProjectId, type GameIdentity, type ProjectId } from "../../../src/gameIdentity.ts";
import { inspectEditableProject, updateAcceptedSourceClaims } from "./projectWorkspaceSource.ts";
import type {
  authoringFingerprint,
  commitProject,
  ProjectCommitRequest,
  ProjectCommitReceipt,
} from "./gameStorage.ts";
import { createProjectAutosave } from "./projectAutosave.ts";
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
import type { CachedGameData } from "./gameTypes.ts";
import {
  captureProjectJournal,
  journalCandidate,
  type ProjectJournalCapture,
} from "./projectJournalCapture.ts";
import type { ProjectJournalOperation } from "./projectJournalReplay.ts";
import { sameProjectContent, type ProjectChange } from "../../../src/authoring/projectContent.ts";
import { openProjectDrafts } from "./projectPartDrafts.ts";
import type { PreviewUpdateOutcome } from "../worker/workerProtocol.ts";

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
interface PendingAdmission {
  readonly image: ProjectDocumentsCompile;
  readonly preparedRoom: boolean;
}
/* Project documents and play position have separate acknowledgements.
 * State            | Editors / actions         | Flush / Retry     | Exit / Reload
 * writable-clean   | accept; drain actions     | drain             | drain, leave / reopen
 * writable-pending | retain buffers; drain     | drain             | drain, leave / reopen
 * writable-failed  | retain buffers; refuse    | exact Retry       | hold; Retry or discard
 * stale / removed  | read-only; buffers visible| refuse            | leave / reopen, no writes
 * recovering       | accepted or legacy replay | wait              | wait
 * closed           | refuse                    | refuse            | already left
 * Saved means project documents are stored in IndexedDB. Runtime admission
 * and play progress have their own owners. Unaccepted buffers stay in memory;
 * closing before Saved can lose them. Unsaved edits downloads current buffers
 * without compiling or saving. Download exports accepted project/game content.
 * Accepted captures publish only under an acquired journal lock. Recovery keeps
 * exact commit identity and acknowledges only observed entries. Readers retain
 * v1/v2 journals. Stale/removed callbacks stop before ownership is released.
 * Name, Restore, Clear, guided actions, WORDS and agent changes drain the writer.
 * Checkpoint preparation checks stored document identity, returning not ready when
 * the captured identity cannot publish. Admission requests a fresh checkpoint.
 * Resume requires matching project, revision, lifetime and profile; mismatch
 * preserves the old position and offers an explicit start of the latest version.
 * The IndexedDB lifetime fence prevents removed writers recreating project data.
 */
export interface PendingProjectRestart {
  readonly action: "restart" | "reenter";
  readonly reason: string;
}
export interface ComputedRoomRemovalReview {
  readonly documentId: string;
  readonly cursor: string | null;
  readonly resources: readonly string[];
  readonly messages: readonly string[];
}

function plainOutcomeReason<T extends PreviewUpdateOutcome | undefined>(outcome: T): T {
  return (outcome?.reason ? { ...outcome, reason: restartReason(outcome.reason) } : outcome) as T;
}

function restartReason(reason: string): string {
  return (
    reason
      .replace(
        /^preview candidate removes (logic|picture|view|sound) resource (\d+)/,
        "This change removes $1 $2",
      )
      .replace(/^preview candidate /, "This change ")
      .replace(/; restart applies.*$/, "")
      .replace(
        /logic (\d+) holds a nonzero scan.start resume offset/,
        "LOGIC $1 remembers a position in its instructions.",
      )
      .replace(
        /view (\d+) changes its loop\/cel layout while loaded/,
        "VIEW $1 has new loops or cels for a loaded actor.",
      )
      .replace(
        /view (\d+) changes the live geometry of object (\d+)/,
        "VIEW $1 changes the size of actor $2.",
      )
      .replace(/view (\d+) is baked into add.to.pic/, "VIEW $1 is drawn into the room background.")
      .replace(/\bview\b/g, "VIEW")
      .replace(/\blogic\b/g, "LOGIC")
      .replace(/\bpicture\b/g, "PICTURE")
      .replace(/\bsound\b/g, "SOUND")
      // Plain words, after the resource names: these sentences name no resource.
      .replace(
        /^Entering the room again does not redraw it$/,
        "This room keeps its picture when it starts again.",
      )
      .replace(
        /^Picture replay evidence is incomplete$/,
        "The game can't update the picture on screen right now.",
      )
  );
}
interface SessionStorage {
  readonly commit: typeof commitProject;
  readonly fingerprint: typeof authoringFingerprint;
}
const owners = new Map<string, ReturnType<typeof createSession>>();
export function openOwnedProjectSession(
  input: Parameters<typeof createSession>[0],
  storage: SessionStorage,
) {
  const previous = owners.get(input.data.projectId);
  if (
    previous !== undefined &&
    previous.runToken === input.admission.runToken &&
    previous.lifetime === input.lifetime
  )
    return previous;
  previous?.dispose();
  const session = createSession(input, storage);
  owners.set(input.data.projectId, session);
  return session;
}
function createSession(
  input: {
    readonly data: CachedGameData;
    readonly lifetime: string;
    readonly admission: {
      readonly runToken: string;
      admit(
        compiled: ProjectDocumentsCompile,
        versions: { key: string; version: number }[],
        mode?: "keep",
      ): Promise<PreviewUpdateOutcome>;
      admitPreparedRoom?(
        compiled: ProjectDocumentsCompile,
        versions: { key: string; version: number }[],
      ): Promise<PreviewUpdateOutcome>;
      restart?(
        compiled: ProjectDocumentsCompile,
        versions: { key: string; version: number }[],
      ): Promise<PreviewUpdateOutcome>;
      reenter?(
        compiled: ProjectDocumentsCompile,
        versions: { key: string; version: number }[],
        launch?: RoomLaunchRequest,
      ): Promise<PreviewUpdateOutcome>;
    };
    readonly openedAt?: number;
    readonly forkParent?: GameIdentity;
    readonly workingDocumentId?: string;
    readonly current?: () => boolean;
    readonly boundary?: () => Promise<void>;
    readonly write?: (request: ProjectCommitRequest) => Promise<ProjectCommitReceipt>;
    readonly publish?: (
      snapshot: ProjectSnapshot,
      data: ProjectCommitRequest["data"],
      outcome?: PreviewUpdateOutcome,
      nativeInstalled?: boolean,
      documentOnly?: boolean,
    ) => void;
    readonly roomGenerationChanged?: (enabled: boolean) => void;
    readonly changed?: () => void;
    readonly checkpointReady?: () => void;
    readonly forked?: (
      data: CachedGameData,
      lifetime: string,
      documentOnly?: boolean,
    ) => void | Promise<void>;
    readonly saved?: (
      data: ProjectCommitRequest["data"],
      lifetime: string,
      generation: number,
      documentOnly?: boolean,
    ) => void;
  },
  storage: SessionStorage,
) {
  const data = structuredClone(input.data);
  const openedProjectId = data.projectId;
  function automaticWritesAllowed() {
    try {
      return (
        typeof localStorage === "undefined" ||
        !hasUnresolvedProjectSaveJournal(localStorage, openedProjectId, journalKey)
      );
    } catch {
      // Unreadable storage cannot establish that recovery has no pending base.
      return false;
    }
  }
  const openedAt = input.openedAt ?? Date.now();
  data.chats = migrateAgentChats(data);
  const updateDue = (data.authoringConventions?.version ?? 0) < 1;
  const inspection = inspectEditableProject(data, updateDue);
  let sourceClaimBase = inspection.documents;
  const history = new ProjectHistory(
    sha256Hex,
    data.projectHistory === undefined
      ? undefined
      : readProjectHistory(data.projectHistory, sha256Hex),
  );
  let openedDocuments =
    data.workspace === undefined
      ? inspection.documents
      : data.projectHistory === undefined
        ? { ...inspection.documents, ...readProjectWorkspace(data.workspace) }
        : readProjectWorkspace(data.workspace);
  const conventions = projectConventions(data);
  const scriptSizeMigration =
    updateDue && isLegacyAuthoredProject(data)
      ? migrateScriptSize(openedDocuments, data.files)
      : null;
  const viewRebuilds = inspection.viewRebuilds;
  const updateChanges = [
    ...(scriptSizeMigration === null
      ? []
      : [{ key: "logic:0", content: scriptSizeMigration["logic:0"]! }]),
    ...Object.entries(viewRebuilds).map(([key, content]) => ({ key, content })),
  ];
  let updatePending = updateChanges.length > 0;
  // Start with the stored native VIEWs so Undo restores their exact bytes.
  // The author's source returns through the ordinary commit below.
  if (Object.keys(viewRebuilds).length)
    openedDocuments = {
      ...openedDocuments,
      ...Object.fromEntries(
        Object.keys(viewRebuilds).map((key) => [key, inspection.documents[key]!]),
      ),
    };
  // History owns accepted drafts even when diagnostics kept older runnable bytes.
  // Unaccepted VIEW claims still stay inactive beside the native fallback.
  const acceptedHistory = history.capture();
  const acceptedDocuments = acceptedHistory.commits.find(
    (commit) => commit.id === acceptedHistory.cursor,
  )?.documents;
  for (const key of Object.keys(inspection.rejectedSources)) {
    const hash = acceptedDocuments?.[key];
    const acceptedDraft =
      typeof hash === "string" &&
      sameProjectContent(openedDocuments[key], acceptedHistory.blobs[hash]);
    if (/^view:\d+$/.test(key) && inspection.documents[key] instanceof Uint8Array && !acceptedDraft)
      openedDocuments = { ...openedDocuments, [key]: inspection.documents[key]! };
  }

  const documents = openedDocuments;
  const build = compileWorkingProjectImage({
    files: data.files,
    documents,
    fallback: inspection.documents,
    history: history.capture(),
    profileId: inspection.profileId,
    ...(input.workingDocumentId === undefined ? {} : { documentId: input.workingDocumentId }),
  });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
  let sourceClaimsNeedCapture =
    storage.fingerprint(data.authoringState, data.workspace) !==
    storage.fingerprint(
      updateAcceptedSourceClaims(
        data.authoringState,
        sourceClaimBase,
        model.capture().lastAdmissibleBuild!.documents(),
        inspection.profileId,
      ),
      data.workspace,
    );
  // A native-byte baseline keeps existing History immutable and makes Undo exact.
  if (Object.keys(viewRebuilds).length && history.capture().cursor !== null)
    history.record(documents, {
      label: "Before update",
      origin: "view",
      author: "creator",
      time: openedAt,
    });
  if (history.capture().cursor === null) {
    const genesis = data.chats.chats.find((chat) => chat.title === `Created ${data.title}`);
    const result = genesis?.messages.findLast((message) => message.role === "assistant");
    history.record(documents, {
      label: genesis ? `AI: ${genesis.title}` : "Opened",
      origin: "template",
      author: genesis ? "agent" : "creator",
      time: openedAt,
      ...(genesis && result ? { chatId: genesis.id, messageId: result.id } : {}),
    });
  }

  let pendingRestart: PendingProjectRestart | null = null;
  let pendingAdmission: PendingAdmission | undefined;
  let admissionTail: Promise<void> | undefined;
  let disposed = false;
  let writeBlock: "stale" | "removed" | "yielded" | undefined;
  let epoch = 0;
  let serial = 0;
  let forkId: CachedGameData["projectId"] | undefined;
  let tail = Promise.resolve();
  let documentTail = tail;
  let queued = 0;
  let checkpointPending = false;
  let checkpointRevision: string | undefined;
  let diagnostics: PreparedProjectEdit["diagnostics"] = prepareProjectEdit({
    model,
    proposal: model.propose(model.capture(), "Opened", []),
    profileId: inspection.profileId,
    policy: { allowMissingRooms: data.roomGeneration === true },
  }).diagnostics;
  const observers = new Set<() => void>();
  let expected: NonNullable<ProjectCommitRequest["expected"]> = {
    projectId: data.projectId,
    lifetime: input.lifetime,
    generation: data.generation ?? 0,
    revision: computeResourceRevision(data.files),
    authoring: storage.fingerprint(data.authoringState, data.workspace),
    buildId: build.build.identity.buildId,
  };
  const current = () => !disposed && (input.current?.() ?? true);
  const versions = (snapshot: ProjectSnapshot) =>
    snapshot.keys.map((key) => ({ key, version: snapshot.version(key) }));
  function checkpointResourcesReady() {
    const revision = model.capture().lastAdmissibleBuild!.identity.revision;
    // Undo can return to the stored revision while a different revision is
    // still writing. That write must settle before progress can name this body.
    return (
      expected.revision === revision &&
      !autosave
        .captures()
        .some(
          (capture) =>
            !capture.acknowledged &&
            !capture.skipped &&
            capture.snapshot.lastAdmissibleBuild!.identity.revision !== revision,
        )
    );
  }
  function notify() {
    if (disposed) return;
    input.changed?.();
    for (const observer of observers) {
      try {
        observer();
      } catch {
        /* A presentation observer cannot cancel the owned save. */
      }
    }
    // Retry owed checkpoints once storage holds the admitted resources.
    // Document writes do not move that revision.
    if (
      checkpointPending &&
      current() &&
      writeBlock === undefined &&
      checkpointResourcesReady() &&
      pendingAdmission === undefined &&
      (pendingRestart === null ||
        (checkpointRevision !== undefined &&
          checkpointRevision === model.capture().lastAdmissibleBuild!.identity.revision))
    ) {
      checkpointPending = false;
      checkpointRevision = undefined;
      input.checkpointReady?.();
    }
  }
  let journalBase = structuredClone(input.data);
  let journalExpected = { ...expected };
  let journalImage = model.capture().lastAdmissibleBuild!.documentId;
  let operationBase = 0;
  let operationSerial = 0;
  let operations: { index: number; operation: ProjectJournalOperation }[] = [];
  function recordOperation(operation: ProjectJournalOperation) {
    operations.push({ index: ++operationSerial, operation });
  }
  let journalFrame: number | undefined;
  let journalKey = projectSaveJournalKey(data.projectId, input.admission.runToken);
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
          if (disposed) return false;
          journalReady = held;
          if (!held) {
            locksUnavailable = true;
            session.stopWrites();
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
      commitId: `edit-${input.admission.runToken}-${++serial}`,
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
    if (disposed) return { status: "skipped", reason: "disposed" };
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
  function scheduleJournal() {
    if (
      input.write !== undefined ||
      disposed ||
      writeBlock !== undefined ||
      !journalReady ||
      typeof localStorage === "undefined" ||
      journalFrame !== undefined
    )
      return;
    const flush = () => {
      persistPending();
    };
    journalFrame =
      typeof requestAnimationFrame === "undefined"
        ? (setTimeout(flush, 0) as unknown as number)
        : requestAnimationFrame(flush);
  }
  function pageHideJournal() {
    persistPending();
  }
  function hiddenJournal() {
    if (document.visibilityState === "hidden") persistPending();
  }
  if (input.write === undefined && typeof addEventListener !== "undefined") {
    addEventListener("pagehide", pageHideJournal);
    document.addEventListener("visibilitychange", hiddenJournal);
  }
  const autosave = createProjectAutosave<SessionSave, ProjectCommitReceipt | undefined>({
    current,
    write: async (capture) => {
      if (input.write === undefined && !(await releaseJournal.ready))
        throw new Error("Editing needs Web Locks. Download this project.");
      if (writeBlock !== undefined || disposed) throw new Error(session.saveStatus().message);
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
          nextKey = projectSaveJournalKey(receipt.saved.projectId, input.admission.runToken);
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
            session.stopWrites();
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
        const existingDestination = owners.get(receipt.saved.projectId);
        if (existingDestination !== undefined && existingDestination !== session) {
          const hasSuccessor =
            queued > 0 ||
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
            if (owners.get(data.projectId) === session) owners.delete(data.projectId);
            notify();
            return;
          }
          session.stopWrites("stale");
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
        if (owners.get(oldProjectId) === session) owners.delete(oldProjectId);
        // Apply only receipt-owned identity and storage fields; keep newer
        // mutable session settings such as roomGeneration, chats and references.
        data.projectId = receipt.saved.projectId;
        data.generation = receipt.saved.generation;
        data.title = capture.request!.data.title;
        data.imported = capture.request!.data.imported;
        data.roomGeneration = data.roomGeneration === true;
        if (capture.request!.data.authoringState !== undefined)
          data.authoringState = capture.request!.data.authoringState;
        sourceClaimBase = capture.snapshot.lastAdmissibleBuild!.documents();
        owners.set(data.projectId, session);
      }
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
      session.stopWrites(error.name === "ProjectDeletedError" ? "removed" : "stale");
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
    const acceptedState = updateAcceptedSourceClaims(
      data.authoringState,
      sourceClaimBase,
      image.documents(),
      inspection.profileId,
    );
    const authoringState = acceptedState === undefined ? undefined : { ...acceptedState };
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
      ...(typeof image.documents()["world"] === "string"
        ? {
            authoringState: {
              ...savedAuthoringState,
              authoring: {
                ...(data.authoringState?.["authoring"] as Record<string, unknown> | undefined),
                version: 1,
                bindings: JSON.parse((image.documents()["bindings"] as string | undefined) ?? "{}"),
                world: JSON.parse(image.documents()["world"] as string),
              },
            },
          }
        : {}),
    };
    const tests = snapshot.read("tests")?.content;
    delete next.files["TESTS.JSON"];
    if (tests !== undefined)
      next.files["TESTS.JSON"] =
        typeof tests === "string" ? new TextEncoder().encode(tests) : tests.slice();
    if (next.files["WORDS.TOK"] !== undefined)
      next.words = parseWordsTok(next.files["WORDS.TOK"]).map(({ word, id }) => [word, id]);
    input.publish?.(snapshot, next, outcome, nativeInstalled, documentOnly);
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
  let partDrafts:
    | {
        readonly projectId: ProjectId;
        readonly lifetime: string;
        readonly store: ReturnType<typeof openProjectDrafts>;
      }
    | undefined;
  function openOwnedPartDrafts(
    projectId: ProjectId,
    lifetime: string,
    transferFrom?: ReturnType<typeof openProjectDrafts>,
  ) {
    const store = openProjectDrafts({
      projectId,
      lifetime,
      currentImage: () => model.capture().documentId,
      canWrite: () => current() && writeBlock === undefined && partDrafts?.store === store,
      read: (key) => model.capture().read(key)?.content,
      changed() {
        if (partDrafts?.store !== store) return;
        for (const observer of draftObservers) observer();
      },
      ...(transferFrom === undefined ? {} : { transferFrom }),
    });
    return { projectId, lifetime, store };
  }
  function disposePartDrafts(): void {
    partDrafts?.store.dispose();
  }
  function adoptPartDraftsOnFork(): void {
    if (
      partDrafts === undefined ||
      (partDrafts.projectId === data.projectId && partDrafts.lifetime === expected.lifetime)
    )
      return;
    const previous = partDrafts.store;
    if (previous.isReady() && (previous.isBlocked() || previous.changes().length === 0)) {
      previous.dispose();
      partDrafts = undefined;
      return;
    }
    if (!current() || writeBlock !== undefined) return;
    const next = openOwnedPartDrafts(data.projectId, expected.lifetime, previous);
    partDrafts = next;
    void next.store.flush().catch(() => {
      /* Pending retirement stays on the remix draft store until a retry flushes durably. */
    });
    for (const observer of draftObservers) observer();
  }
  function removalDrafts() {
    const base = model.capture();
    return (partDrafts?.store.changes() ?? []).flatMap(({ key, content }) =>
      content === null || sameProjectContent(content, base.read(key)?.content)
        ? []
        : [{ key, content }],
    );
  }
  const draftObservers = new Set<() => void>();
  async function apply(
    proposal: ProjectProposal,
    metadata: ProjectCommitMetadata,
    action?: ProjectHistoryAction,
    preparedRoom = false,
    beforeCommit?: () => void,
    updateMode?: "keep" | "reenter",
    reviewedComputedRoomJumps?: readonly string[],
    launch?: RoomLaunchRequest,
    reviewedRenumbering?: ReviewedRenumbering,
    beforeRenumber?: readonly ProjectChange[],
    automatic = false,
  ) {
    await ready;
    beforeCommit?.();
    if (!current() || autosave.status().state === "conflict")
      throw new Error("Project session is closed for writes.");
    let prospectiveHistory: ProjectHistory | undefined;
    const documentChanges = proposal.changes();
    const tests = proposal.documents()["tests"];
    if (
      action === undefined &&
      tests !== undefined &&
      documentChanges.some((change) => change.key === "tests")
    )
      parseGameTests(
        typeof tests === "string" ? new TextEncoder().encode(tests) : tests,
        PROFILES[inspection.profileId],
      );
    if (
      documentChanges.every((change) => change.key === "tests") &&
      (documentChanges.length > 0 || (!preparedRoom && updateMode === undefined))
    ) {
      // Documents about the game save and undo independently of its executable build.
      const application = model.issueApplication(proposal);
      if (action === undefined) {
        prospectiveHistory = new ProjectHistory(sha256Hex, history.capture());
        prospectiveHistory.record(proposal.documents(), metadata);
      }
      beforeCommit?.();
      const before = model.capture();
      const snapshot = model.apply(application);
      partDrafts?.store.rebase(
        { documentId: before.documentId, world: before.read("world")?.content },
        { documentId: snapshot.documentId, world: snapshot.read("world")?.content },
      );
      if (action !== undefined) history.accept(action);
      else if (prospectiveHistory !== undefined) history.acceptRecorded(prospectiveHistory);
      else history.record(snapshot.documents(), metadata);
      recordOperation({
        kind: "edit",
        changes: documentChanges.map((change) => ({
          ...change,
          version: snapshot.version(change.key),
        })),
        metadata,
        ...(action === undefined
          ? {}
          : { action: { direction: action.direction, target: action.target } }),
      });
      captureSave(snapshot, undefined, false, true, true, automatic);
      return { status: "committed" as const, diagnostics };
    }
    if (action !== undefined)
      reviewedRenumbering ??= projectRenumberingBetween(
        model.capture().documents(),
        proposal.documents(),
        PROFILES[inspection.profileId],
      );
    const beforeNumberDocuments = beforeRenumber?.length
      ? model.propose(proposal.base, "Edits before number change", beforeRenumber).documents()
      : undefined;
    const fence = {
      projectId: data.projectId,
      lifetime: input.lifetime,
      sessionEpoch: epoch,
      workerRunToken: input.admission.runToken,
      generation: expected.generation,
    };
    const edit = await prepareAndAdmitProjectEdit({
      model,
      proposal,
      profileId: inspection.profileId,
      allowMissingRooms: data.roomGeneration === true,
      reviewedComputedRoomJumps,
      reviewedRenumbering,
      drafts: removalDrafts(),
      current: () =>
        current() &&
        writeBlock === undefined &&
        epoch === fence.sessionEpoch &&
        input.lifetime === fence.lifetime &&
        input.admission.runToken === fence.workerRunToken &&
        // The first save may finish this session's catalog fork while an
        // admitted edit waits. Its new body has its own generation counter.
        ((data.projectId === fence.projectId && expected.generation >= fence.generation) ||
          (fence.projectId === openedProjectId && data.projectId === forkId)),
      preflight(preparedEdit) {
        beforeCommit?.();
        if (action === undefined) {
          prospectiveHistory = new ProjectHistory(sha256Hex, history.capture());
          const prospective = prospectiveHistory;
          if (beforeNumberDocuments)
            prospective.record(beforeNumberDocuments, {
              ...metadata,
              label: "Edits before number change",
            });
          // Record the candidate as prepared: preparation may transform the
          // proposal (for example pruning Launches of a removed room), and a
          // history failure must refuse the edit before any admission attempt.
          prospective.record(preparedEdit.proposal.documents(), metadata);
        }
      },
      admit: (compiled, documents) => {
        beforeCommit?.();
        if (updateMode !== undefined) {
          const admit = updateMode === "reenter" ? input.admission.reenter : input.admission.admit;
          if (admit === undefined)
            throw new Error("This game cannot restart its room. Use Update and keep playing.");
          return (async () => {
            let outcome: PreviewUpdateOutcome;
            do {
              if (!current() || writeBlock !== undefined)
                throw new Error("Reopen this game before updating.");
              outcome =
                updateMode === "keep"
                  ? await input.admission.admit(compiled, documents, "keep")
                  : launch
                    ? await input.admission.reenter!(compiled, documents, launch)
                    : await admit(compiled, documents);
              if (outcome.status === "deferred")
                await (input.boundary?.() ??
                  new Promise<void>((resolve) => setTimeout(resolve, 50)));
            } while (outcome.status === "deferred");
            return outcome;
          })();
        }
        return preparedRoom && input.admission.admitPreparedRoom
          ? input.admission.admitPreparedRoom(compiled, documents)
          : input.admission.admit(compiled, documents);
      },
    });
    const { prepared, outcome, changes } = edit;
    beforeCommit?.();
    if (
      prepared.compiled === undefined &&
      action !== undefined &&
      prepared.removedResources.length
    ) {
      return { status: "diagnostics" as const, diagnostics: prepared.diagnostics };
    }
    if (
      updateMode !== undefined &&
      (prepared.compiled === undefined ||
        (outcome !== undefined && !["committed", "unchanged"].includes(outcome.status)))
    ) {
      diagnostics = prepared.diagnostics;
      notify();
      return {
        ...(plainOutcomeReason(outcome) ?? { status: "diagnostics" as const }),
        diagnostics,
      };
    }
    if (
      outcome !== undefined &&
      outcome.status !== "committed" &&
      outcome.status !== "unchanged" &&
      outcome.status !== "restartRequired" &&
      outcome.status !== "deferred"
    )
      return { ...plainOutcomeReason(outcome), diagnostics: prepared.diagnostics };
    const hadPendingActivation = pendingRestart !== null || pendingAdmission !== undefined;
    if (outcome?.status === "restartRequired") pendingRestart = restartFor(outcome);
    else if (prepared.compiled !== undefined) pendingRestart = null;
    if (prepared.compiled !== undefined)
      pendingAdmission =
        outcome?.status === "deferred" ? { image: prepared.compiled, preparedRoom } : undefined;
    diagnostics = prepared.diagnostics;
    const before = model.capture();
    const snapshot = model.apply(prepared.application);
    if (
      updatePending &&
      updateChanges.every(({ key, content }) =>
        changes.some((change) => change.key === key && sameProjectContent(change.content, content)),
      )
    )
      updatePending = false;
    partDrafts?.store.rebase(
      { documentId: before.documentId, world: before.read("world")?.content },
      { documentId: snapshot.documentId, world: snapshot.read("world")?.content },
    );
    if (action !== undefined) history.accept(action);
    else if (prospectiveHistory !== undefined) history.acceptRecorded(prospectiveHistory);
    else history.record(snapshot.documents(), metadata);
    recordOperation({
      kind: "edit",
      ...(reviewedRenumbering === undefined ? {} : { reviewedRenumbering }),
      ...(beforeRenumber === undefined ? {} : { beforeRenumber }),
      ...(reviewedComputedRoomJumps === undefined ? {} : { reviewedComputedRoomJumps }),
      changes: changes.map((change) => ({ ...change, version: snapshot.version(change.key) })),
      metadata,
      ...(action === undefined
        ? {}
        : { action: { direction: action.direction, target: action.target } }),
    });
    if (
      (outcome?.status === "committed" || outcome?.status === "unchanged") &&
      (before.lastAdmissibleBuild!.identity.revision !==
        snapshot.lastAdmissibleBuild!.identity.revision ||
        hadPendingActivation ||
        updateMode === "reenter")
    ) {
      checkpointPending = true;
      checkpointRevision = undefined;
    }
    captureSave(snapshot, outcome, preparedRoom, true, false, automatic);
    if (pendingAdmission !== undefined) void retryAdmission();
    return {
      status:
        outcome?.status === "restartRequired"
          ? ("restartRequired" as const)
          : prepared.compiled === undefined
            ? ("diagnostics" as const)
            : ("committed" as const),
      ...(outcome?.status === "restartRequired" && outcome.reason
        ? { reason: restartReason(outcome.reason) }
        : {}),
      diagnostics: prepared.diagnostics,
    };
  }
  function schedule<T>(operation: () => Promise<T>, savesDocuments = true): Promise<T> {
    if (savesDocuments) queued++;
    notify();
    const result = tail
      .then(async () => {
        await ready;
        if (!current() || writeBlock !== undefined)
          throw new Error(session.saveStatus().message || "Project session is closed for writes.");
        return operation();
      })
      .finally(() => {
        if (savesDocuments) queued--;
        notify();
      });
    tail = result.then(
      () => {},
      () => {},
    );
    if (savesDocuments) documentTail = tail;
    return result;
  }
  function retryAdmission(): Promise<void> {
    if (admissionTail !== undefined) return admissionTail;
    admissionTail = settleAdmission().finally(() => {
      admissionTail = undefined;
    });
    return admissionTail;
  }
  async function settleAdmission(): Promise<void> {
    try {
      while (current() && writeBlock === undefined && pendingAdmission !== undefined) {
        await (input.boundary?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 50)));
        await schedule(async () => {
          const pending = pendingAdmission;
          if (!current() || writeBlock !== undefined || pending === undefined) return;
          const before = model.capture();
          const outcome = await (pending.preparedRoom && input.admission.admitPreparedRoom
            ? input.admission.admitPreparedRoom(pending.image, versions(before))
            : input.admission.admit(pending.image, versions(before)));
          if (!current() || writeBlock !== undefined || pendingAdmission !== pending) return;
          if (outcome.status === "deferred") return;
          pendingAdmission = undefined;
          if (outcome.status === "restartRequired") pendingRestart = restartFor(outcome);
          if (outcome.status === "committed" || outcome.status === "unchanged") {
            checkpointPending = true;
            checkpointRevision = undefined;
            captureSave(before, outcome, false, false);
          }
          notify();
        }, false);
      }
    } catch (cause) {
      if (current() && writeBlock === undefined) {
        pendingAdmission = undefined;
        pendingRestart = {
          action: "restart",
          reason: cause instanceof Error ? cause.message : String(cause),
        };
        notify();
      }
    }
  }
  function restartFor(outcome: PreviewUpdateOutcome): PendingProjectRestart {
    return {
      action: outcome.roomReentry === true ? "reenter" : "restart",
      reason: restartReason(outcome.reason ?? "This image needs a game restart."),
    };
  }
  async function activate(mode: "restart" | "reenter") {
    if (!current() || autosave.status().state === "conflict")
      throw new Error("Project session is closed for writes.");
    if (pendingRestart === null) return undefined;
    const before = model.capture();
    const prepared = prepareProjectEdit({
      model,
      proposal: model.propose(before, mode === "restart" ? "Restart" : "Re-enter room", []),
      profileId: inspection.profileId,
      policy: { allowMissingRooms: data.roomGeneration === true },
    });
    if (prepared.compiled === undefined)
      return { status: "diagnostics" as const, diagnostics: prepared.diagnostics };
    const admit = mode === "restart" ? input.admission.restart : input.admission.reenter;
    if (admit === undefined) throw new Error("The running game cannot use this action.");
    let outcome: PreviewUpdateOutcome;
    do {
      if (!current() || writeBlock !== undefined)
        throw new Error("Project session was closed for writes.");
      outcome = await admit(prepared.compiled, versions(before));
      if (!current() || writeBlock !== undefined) throw new Error("Project action was superseded.");
      if (outcome.status === "deferred")
        await (input.boundary?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 50)));
    } while (outcome.status === "deferred");
    if (
      !current() ||
      writeBlock !== undefined ||
      !sameNonTestDocuments(before.documents(), model.capture().documents())
    )
      throw new Error("Project restart was superseded.");
    if (outcome.status === "committed" || outcome.status === "unchanged") {
      pendingRestart = null;
      const latest = model.capture();
      const application =
        latest.documentId === before.documentId
          ? prepared.application
          : prepareProjectEdit({
              model,
              proposal: model.propose(latest, "Restart", []),
              profileId: inspection.profileId,
              policy: { allowMissingRooms: data.roomGeneration === true },
            }).application;
      checkpointPending = true;
      checkpointRevision = undefined;
      captureSave(model.apply(application), outcome);
    }
    if (outcome.status === "restartRequired") {
      pendingRestart = restartFor(outcome);
      notify();
    }
    return outcome;
  }
  const session = {
    legacyRoomMemory: isLegacyAuthoredProject(data),
    model,
    history,
    ready,
    drafts() {
      adoptPartDraftsOnFork();
      partDrafts ??= openOwnedPartDrafts(data.projectId, expected.lifetime);
      return partDrafts.store;
    },
    subscribeDrafts(observer: () => void) {
      draftObservers.add(observer);
      return () => {
        draftObservers.delete(observer);
      };
    },
    workingSnapshot(): ProjectSnapshot {
      const base = model.capture();
      const changes = Object.fromEntries(
        (partDrafts?.store.changes() ?? []).map(({ key, content }) => [key, content]),
      );
      const keys = new Set(base.keys);
      for (const [key, content] of Object.entries(changes)) {
        if (content === null) keys.delete(key);
        else keys.add(key);
      }
      return {
        ...base,
        keys: [...keys],
        read(key) {
          if (!Object.hasOwn(changes, key)) return base.read(key);
          const content = changes[key];
          return content == null ? undefined : { key, version: base.version(key) + 1, content };
        },
        documents() {
          const documents = { ...base.documents() };
          for (const [key, content] of Object.entries(changes)) {
            if (content === null) delete documents[key];
            else if (content !== undefined) documents[key] = content;
          }
          return documents;
        },
      };
    },
    async stage(changes: readonly ProjectChange[]) {
      const drafts = session.drafts();
      await drafts.ready;
      if (!current() || writeBlock !== undefined)
        throw new Error(session.saveStatus().message || "Reopen this game before editing.");
      const world = changes.find((change) => change.key === "world");
      if (
        world &&
        typeof world.content === "string" &&
        sameWorldGameContent(session.workingSnapshot().read("world")?.content, world.content)
      ) {
        const edited = world.content;
        const result = await schedule(() =>
          apply(
            model.propose(model.capture(), "Edit launches", [
              {
                key: "world",
                content: copyWorldLaunches(model.capture().read("world")?.content, edited),
              },
            ]),
            { label: "Edit launches", origin: "logic", author: "creator", time: Date.now() },
          ),
        );
        if (result.status !== "committed")
          throw new Error("Launch changes could not be saved. Try again.");
        const remaining = changes.filter((change) => change.key !== "world");
        if (remaining.length) drafts.stageTransaction(remaining);
        return result;
      }
      drafts.stageTransaction(changes);
      return { status: "draft" as const, diagnostics: [] };
    },
    update(
      changes: readonly ProjectChange[],
      restartRoom = false,
      launch?: RoomLaunchRequest,
      reviewedRenumbering?: ReviewedRenumbering,
    ) {
      return schedule(() =>
        apply(
          model.propose(model.capture(), "Update game", changes),
          { label: "Update game", origin: "logic", author: "creator", time: Date.now() },
          undefined,
          false,
          undefined,
          restartRoom ? "reenter" : "keep",
          undefined,
          launch,
          reviewedRenumbering,
          reviewedRenumbering ? partDrafts?.store.changes() : undefined,
        ),
      );
    },
    get closed() {
      return !current();
    },
    get allowMissingRooms() {
      return data.roomGeneration === true;
    },
    setRoomGeneration(enabled: boolean) {
      return schedule(async () => {
        await ready;
        if (!current() || writeBlock !== undefined)
          throw new Error("Reopen this game before changing its settings.");
        if (data.roomGeneration === enabled) return;
        data.roomGeneration = enabled;
        diagnostics = prepareProjectEdit({
          model,
          proposal: model.propose(model.capture(), "Room generation", []),
          profileId: inspection.profileId,
          policy: { allowMissingRooms: enabled },
        }).diagnostics;
        recordOperation({ kind: "roomGeneration", enabled });
        input.roomGenerationChanged?.(enabled);
        captureSave(model.capture());
        notify();
      });
    },
    chats() {
      return readAgentChats(data.chats);
    },
    saveChats(chats: AgentChats) {
      return schedule(async () => {
        if (!current() || writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        data.chats = readAgentChats(chats);
        recordOperation({ kind: "chats", chats: data.chats });
        captureSave(model.capture(), undefined, false, true, true);
      });
    },
    /**
     * Change the project's reference art beside its documents, so the write
     * carries this session's generation. References stay outside History;
     * the journal keeps them as capture metadata. Null from `mutate` aborts.
     */
    saveReferences(
      mutate: (
        current: NonNullable<CachedGameData["references"]>,
      ) => NonNullable<CachedGameData["references"]> | null,
    ) {
      return schedule(async () => {
        if (!current() || writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        const next = mutate(data.references ?? []);
        if (next === null) return null;
        data.references = next;
        captureSave(model.capture());
        return next;
      });
    },
    get lifetime() {
      return expected.lifetime;
    },
    get runToken() {
      return input.admission.runToken;
    },
    get pendingRestart() {
      return pendingRestart;
    },
    get pendingChanges() {
      return queued > 0 || autosave.captures().some((capture) => !capture.acknowledged);
    },
    restartWithChanges() {
      return schedule(() => activate("restart"));
    },
    reenterRoom() {
      return schedule(() => activate("reenter"));
    },
    submit(
      edit: { proposal: ProjectProposal; beforeCommit?: () => void } & Omit<
        ProjectCommitMetadata,
        "time"
      >,
    ) {
      return schedule(() =>
        apply(
          edit.proposal,
          {
            label: edit.label,
            origin: edit.origin,
            author: edit.author,
            time: Date.now(),
            ...(edit.chatId === undefined
              ? {}
              : { chatId: edit.chatId, messageId: edit.messageId! }),
          },
          undefined,
          false,
          edit.beforeCommit,
        ),
      );
    },
    submitPreparedRoom(
      edit: { proposal: ProjectProposal; beforeCommit?: () => void } & Omit<
        ProjectCommitMetadata,
        "time"
      >,
    ) {
      const { proposal, beforeCommit, ...metadata } = edit;
      return schedule(() =>
        apply(proposal, { ...metadata, time: Date.now() }, undefined, true, beforeCommit),
      );
    },
    undo(review?: ComputedRoomRemovalReview) {
      return schedule(async () => {
        if (partDrafts?.store.undo()) return { status: "draft" as const, diagnostics: [] };
        const action = history.undo(model);
        if (action === undefined) return undefined;
        if (action.proposal.changes().every((change) => change.key === "tests"))
          return apply(
            action.proposal,
            { label: "Undo", origin: "history", author: "creator", time: Date.now() },
            action,
          );
        const capture = model.capture();
        const prepared = prepareProjectEdit({
          model,
          proposal: action.proposal,
          profileId: inspection.profileId,
          policy: {
            allowMissingRooms: data.roomGeneration === true,
            reviewedRenumbering: projectRenumberingBetween(
              capture.documents(),
              action.proposal.documents(),
              PROFILES[inspection.profileId],
            ),
          },
          drafts: removalDrafts(),
        });
        const errors = prepared.diagnostics.filter((d) => d.severity === "error");
        if (
          review &&
          (review.documentId !== capture.documentId ||
            review.cursor !== history.capture().cursor ||
            prepared.removedResources.length !== review.resources.length ||
            !prepared.removedResources.every((key) => review.resources.includes(key)))
        )
          throw new Error("This Undo changed. Choose Undo again to review it.");
        if (!review && errors.length && errors.every((d) => d.code === "computed-room-jump")) {
          return {
            status: "reviewRequired" as const,
            review: {
              documentId: capture.documentId,
              cursor: history.capture().cursor,
              resources: prepared.removedResources,
              messages: errors.map((d) => d.message),
            },
          };
        }
        return apply(
          action.proposal,
          { label: "Undo", origin: "history", author: "creator", time: Date.now() },
          action,
          false,
          undefined,
          undefined,
          review?.resources,
        );
      });
    },
    redo() {
      return schedule(async () => {
        if (partDrafts?.store.redo()) return { status: "draft" as const, diagnostics: [] };
        if (partDrafts?.store.status().canUndo) return undefined;
        const action = history.redo(model);
        return action === undefined
          ? undefined
          : apply(
              action.proposal,
              { label: "Redo", origin: "history", author: "creator", time: Date.now() },
              action,
            );
      });
    },
    restore(id: string) {
      return schedule(() => {
        const metadata = { label: "Restore", author: "creator" as const, time: Date.now() };
        const action = history.restore(model, id, metadata);
        return apply(action.proposal, { ...metadata, origin: "history" }, action);
      });
    },
    tag(name: string) {
      return schedule(async () => {
        if (!current() || writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        const cursor = history.capture().cursor;
        if (cursor !== null) {
          history.tag(name, cursor);
          recordOperation({ kind: "tag", name });
          captureSave(model.capture());
        }
      });
    },
    renameTag(name: string, next: string | null) {
      return schedule(async () => {
        if (!current() || writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        history.renameTag(name, next);
        recordOperation({ kind: "renameTag", name, next });
        captureSave(model.capture());
      });
    },
    async flush() {
      if (!current() || writeBlock !== undefined)
        throw new Error(session.saveStatus().message || "Project session was closed.");
      if (sourceClaimsNeedCapture && automaticWritesAllowed())
        await schedule(async () => {
          if (!sourceClaimsNeedCapture) return;
          recordOperation({ kind: "capture" });
          captureSave(model.capture(), undefined, false, true, false, true);
        });
      let scheduled: Promise<unknown>;
      do {
        scheduled = documentTail;
        await scheduled;
        await autosave.flush();
        const status = autosave.status();
        if (status.state !== "saved")
          throw new Error(status.message || "Project save is pending. Retry the save.");
      } while (scheduled !== documentTail);
    },
    async prepareCheckpoint(revision?: string) {
      const status = session.saveStatus();
      const ready =
        current() &&
        writeBlock === undefined &&
        checkpointResourcesReady() &&
        (revision === undefined
          ? pendingAdmission === undefined
          : revision === model.capture().lastAdmissibleBuild!.identity.revision);
      if (
        !ready &&
        current() &&
        writeBlock === undefined &&
        (!checkpointResourcesReady() || pendingAdmission !== undefined)
      ) {
        checkpointPending = true;
        if (checkpointRevision !== model.capture().lastAdmissibleBuild!.identity.revision)
          checkpointRevision = revision;
      }
      if (!ready && status.state === "failed") throw new Error(status.message);
      // A mismatched revision with no readiness blocker needs a new build
      // admission, rather than repeatedly capturing the same running bytes.
      return ready ? ("ready" as const) : ("not_ready" as const);
    },
    retry() {
      return session.flush();
    },
    capture() {
      return {
        snapshot: model.capture(),
        history: history.capture(),
        diagnostics,
        pendingRestart,
        pendingAdmission: pendingAdmission !== undefined,
        save: session.saveStatus(),
      };
    },
    subscribe(observer: () => void) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    saveStatus() {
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
      return queued > 0 && status.state === "saved"
        ? { ...status, state: "pending" as const }
        : status;
    },
    stopWrites(reason: "stale" | "removed" = "stale") {
      if (writeBlock === undefined && reason === "stale") persistPending();
      writeBlock = reason;
      disposePartDrafts();
      cancelScheduledJournal();
      autosave.stop();
      if (reason === "stale" && input.write === undefined && typeof localStorage !== "undefined") {
        const message = session.saveStatus().message;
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
    },
    async replay(operation: ProjectJournalOperation) {
      if (operation.kind === "capture") {
        captureSave(model.capture());
        return;
      }
      if (operation.kind === "roomGeneration") return session.setRoomGeneration(operation.enabled);
      if (operation.kind === "chats") return session.saveChats(operation.chats);
      if (operation.kind === "tag") return session.tag(operation.name);
      if (operation.kind === "renameTag") return session.renameTag(operation.name, operation.next);
      const action =
        operation.action?.direction === "undo"
          ? history.undo(model)
          : operation.action?.direction === "redo"
            ? history.redo(model)
            : operation.action === undefined
              ? undefined
              : history.restore(model, operation.action.target, operation.metadata);
      if (operation.action !== undefined && action?.target !== operation.action.target)
        throw Object.assign(new Error("Project journal History differs from its base."), {
          name: "ProjectJournalRefusalError",
        });
      return apply(
        action?.proposal ??
          model.propose(model.capture(), operation.metadata.label, operation.changes),
        operation.metadata,
        action,
        false,
        undefined,
        undefined,
        operation.reviewedComputedRoomJumps,
        undefined,
        operation.reviewedRenumbering,
        operation.beforeRenumber,
      );
    },
    discard() {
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
        session.dispose();
      }
      if (failure !== undefined) throw failure;
    },
    dispose() {
      cancelScheduledJournal();
      persistPending();
      if (input.write === undefined && typeof removeEventListener !== "undefined") {
        removeEventListener("pagehide", pageHideJournal);
        document.removeEventListener("visibilitychange", hiddenJournal);
      }
      disposePartDrafts();
      draftObservers.clear();
      disposed = true;
      epoch++;
      autosave.dispose();
      pendingJournal?.ownership.release();
      pendingJournal = undefined;
      releaseJournal.release();
      releaseRetainedJournals();
      for (const observer of observers) {
        try {
          observer();
        } catch {
          /* Closing retires every observer. */
        }
      }
      observers.clear();
      if (owners.get(data.projectId) === session) owners.delete(data.projectId);
    },
  };
  // Both repairs share one admission and durable write. Refused writes leave
  // the old bytes and conventions intact, so reopening retries the whole step.
  // Journal recovery replays its recorded proposal instead of creating another.
  if (updateChanges.length && input.workingDocumentId === undefined && automaticWritesAllowed())
    void schedule(() =>
      apply(
        model.propose(model.capture(), PROJECT_UPDATE_LABEL, updateChanges),
        { label: PROJECT_UPDATE_LABEL, origin: "logic", author: "creator", time: Date.now() },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).catch(() => {
      /* Save status reports failures; reopening retries the stored old bytes. */
    });
  return session;
}
/** The History entry an older authored game receives once (CHANGELOG 1.2.5). */
export const PROJECT_UPDATE_LABEL = "Updated for 1.2.5";
export type ProjectSession = ReturnType<typeof openOwnedProjectSession>;

/** Re-run the same preparation and History path before exposing any recovered project. */
export async function rebuildProjectJournal(
  data: CachedGameData,
  capture: ProjectJournalCapture,
  storage: SessionStorage,
): Promise<ProjectCommitRequest> {
  let rebuilt: ProjectCommitRequest["data"] | undefined;
  const session = createSession(
    {
      data,
      lifetime: capture.base.lifetime,
      openedAt: capture.openedAt,
      workingDocumentId: capture.baseImage,
      admission: {
        runToken: "journal-recovery",
        admit: async () => ({
          status: "committed",
          expected: null,
          current: null,
          patchGeneration: 0,
        }),
      },
      write: async () => {
        throw new Error("Recovery prepares before writing.");
      },
      publish: (_snapshot, next) => {
        rebuilt = next;
      },
    },
    storage,
  );
  try {
    for (const operation of capture.operations) await session.replay(operation);
    if (rebuilt === undefined) await session.replay({ kind: "capture" });
    if (
      capture.editorIntent !== true &&
      (session.model.capture().lastAdmissibleBuild?.identity.buildId !== capture.identity.buildId ||
        session.model.capture().lastAdmissibleBuild?.documentId !== capture.image)
    )
      throw Object.assign(
        new Error("Project journal could not rebuild its exact accepted image."),
        { name: "ProjectJournalRefusalError" },
      );
    if (rebuilt === undefined)
      throw Object.assign(new Error("Project journal has no accepted capture."), {
        name: "ProjectJournalRefusalError",
      });
    const snapshot = session.model.capture();
    return journalCandidate(
      capture,
      rebuilt,
      capture.editorIntent
        ? {
            buildId: snapshot.lastAdmissibleBuild!.identity.buildId,
            documents: snapshot.keys.map((key) => ({ key, version: snapshot.version(key) })),
          }
        : undefined,
    );
  } finally {
    session.dispose();
  }
}
