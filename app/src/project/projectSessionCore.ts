import {
  projectConventions,
  isLegacyAuthoredProject,
} from "../../../src/authoring/projectConventions.ts";
/** One editable model and immutable History for an opened project's lifetime. */
import { migrateAgentChats, readAgentChats, type AgentChats } from "../../../src/agent/chats.ts";
import {
  ProjectModel,
  type ProjectImage,
  type ProjectSnapshot,
} from "../../../src/authoring/projectModel.ts";
import { ProjectHistory } from "../../../src/authoring/projectHistory.ts";
import { readProjectHistory } from "../../../src/authoring/projectHistoryCodec.ts";
import { migrateScriptSize } from "../../../src/authoring/scriptSizeMigration.ts";
import { sameWorldGameContent } from "./projectDocumentMerge.ts";
import { mergeWorldLaunches } from "./projectWorld.ts";
import { compileWorkingProjectImage, partSourceCompiles } from "./projectWorkingImage.ts";
import {
  prepareProjectEdit,
  type PreparedProjectEdit,
} from "../../../src/authoring/projectEdit.ts";
import type { ProjectDocumentsCompile } from "../../../src/authoring/projectDocuments.ts";
import type { RoomLaunchRequest } from "../worker/roomLaunch.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import type { GameIdentity, ProjectId } from "../../../src/gameIdentity.ts";
import {
  inspectEditableProject,
  storedSessionDocuments,
  storedWorkspaceDocuments,
} from "./projectWorkspaceSource.ts";
import type { ProjectCommitRequest, ProjectCommitReceipt } from "./gameStorage.ts";
import type { CachedGameData } from "./gameTypes.ts";
import { journalCandidate, type ProjectJournalCapture } from "./projectJournalCapture.ts";
import type { ProjectJournalOperation } from "./projectJournalReplay.ts";
import { sameProjectContent, type ProjectChange } from "../../../src/authoring/projectContent.ts";
import { openProjectDrafts } from "./projectPartDrafts.ts";
import type { PreviewUpdateOutcome } from "../worker/workerProtocol.ts";
import { createProjectSessionAdmission } from "./projectSessionAdmission.ts";
import {
  createProjectSessionJournal,
  type ProjectSessionStorage,
} from "./projectSessionJournal.ts";

export type { PendingProjectRestart } from "./projectSessionAdmission.ts";
const owners = new Map<string, ReturnType<typeof createSession>>();
export function openOwnedProjectSession(
  input: Parameters<typeof createSession>[0],
  storage: ProjectSessionStorage,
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
        launch?: RoomLaunchRequest,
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
    readonly forked?: (data: CachedGameData, lifetime: string) => void | Promise<void>;
    readonly saved?: (
      data: ProjectCommitRequest["data"],
      lifetime: string,
      generation: number,
    ) => void;
  },
  storage: ProjectSessionStorage,
) {
  const data = structuredClone(input.data);
  const openedProjectId = data.projectId;
  const openedAt = input.openedAt ?? Date.now();
  data.chats = migrateAgentChats(data);
  const updateDue = (data.authoringConventions?.version ?? 0) < 1;
  const inspection = inspectEditableProject(data, updateDue);
  const history = new ProjectHistory(
    sha256Hex,
    data.projectHistory === undefined
      ? undefined
      : readProjectHistory(data.projectHistory, sha256Hex),
  );
  const acceptedHistory = history.capture();
  const documents = storedSessionDocuments(data, inspection, acceptedHistory);
  const conventions = projectConventions(data);
  const scriptSizeMigration =
    updateDue && isLegacyAuthoredProject(data)
      ? migrateScriptSize(storedWorkspaceDocuments(data, inspection), data.files)
      : null;
  const viewRebuilds = inspection.viewRebuilds;
  const updateChanges = [
    ...(scriptSizeMigration === null
      ? []
      : [{ key: "logic:0", content: scriptSizeMigration["logic:0"]! }]),
    ...Object.entries(viewRebuilds).map(([key, content]) => ({ key, content })),
  ];
  const build = compileWorkingProjectImage({
    files: data.files,
    documents,
    fallback: inspection.documents,
    history: history.capture(),
    profileId: inspection.profileId,
    ...(input.workingDocumentId === undefined ? {} : { documentId: input.workingDocumentId }),
  });
  const model = new ProjectModel({ documents, build, digest: sha256Hex });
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

  let disposed = false;
  let epoch = 0;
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
  const stops: (() => Promise<boolean> | undefined)[] = [];
  const current = () => !disposed && (input.current?.() ?? true);
  const versions = (snapshot: ProjectSnapshot) =>
    snapshot.keys.map((key) => ({ key, version: snapshot.version(key) }));
  const journal = createProjectSessionJournal({
    data,
    baseData: input.data,
    openedProjectId,
    initialSnapshot: model.capture(),
    storage,
    openedAt,
    lifetime: input.lifetime,
    runToken: input.admission.runToken,
    forkParent: input.forkParent,
    write: input.write,
    publish: input.publish,
    forked: input.forked,
    saved: input.saved,
    history,
    inspection,
    viewRebuilds,
    conventions,
    updateChanges,
    versions,
    current,
    isDisposed: () => disposed,
    queueDepth: () => queued,
    notify,
    disposePartDrafts,
    adoptPartDraftsOnFork,
    owner: (projectId) => owners.get(projectId),
    ownerIsSelf: (projectId) => owners.get(projectId) === session,
    setOwner: (projectId) => {
      owners.set(projectId, session);
    },
    deleteOwnerIfSelf(projectId) {
      if (owners.get(projectId) === session) owners.delete(projectId);
    },
  });
  const admission = createProjectSessionAdmission({
    model,
    history,
    data,
    openedProjectId,
    profileId: inspection.profileId,
    lifetime: input.lifetime,
    admission: input.admission,
    boundary: input.boundary,
    ready: () => journal.ready,
    current,
    writeBlock: () => journal.writeBlock,
    epoch: () => epoch,
    expected: () => journal.expected,
    forkId: () => journal.forkId,
    persistenceState: journal.persistenceState,
    versions,
    schedule,
    draftStore: () => partDrafts?.store,
    removalDrafts,
    recordOperation: journal.recordOperation,
    captureSave: journal.captureSave,
    noteAcceptedChanges: journal.noteAcceptedChanges,
    checkpointNeeded() {
      checkpointPending = true;
      checkpointRevision = undefined;
    },
    notify,
    diagnostics: () => diagnostics,
    setDiagnostics(next) {
      diagnostics = next;
    },
  });
  function checkpointResourcesReady() {
    const revision = model.capture().lastAdmissibleBuild!.identity.revision;
    // Undo can return to the stored revision while a different revision is
    // still writing. That write must settle before progress can name this body.
    return (
      journal.expected.revision === revision &&
      !journal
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
      journal.writeBlock === undefined &&
      checkpointResourcesReady() &&
      admission.pendingAdmission === undefined &&
      (admission.pendingRestart === null ||
        (checkpointRevision !== undefined &&
          checkpointRevision === model.capture().lastAdmissibleBuild!.identity.revision))
    ) {
      checkpointPending = false;
      checkpointRevision = undefined;
      input.checkpointReady?.();
    }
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
      place: () => history.place,
      ...(transferFrom === undefined ? { savedHistory: acceptedHistory } : {}),
      canWrite: () => current() && journal.writeBlock === undefined && partDrafts?.store === store,
      read: (key) => model.capture().read(key)?.content,
      compiles: (key, source, read) => partSourceCompiles(key, source, read, inspection.profileId),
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
      (partDrafts.projectId === data.projectId && partDrafts.lifetime === journal.expected.lifetime)
    )
      return;
    const previous = partDrafts.store;
    if (
      previous.isReady() &&
      (previous.isBlocked() ||
        (previous.changes().length === 0 &&
          previous.waiting().length === 0 &&
          !previous.status().canUndo &&
          !previous.hasPendingRenumber()))
    ) {
      previous.dispose();
      partDrafts = undefined;
      return;
    }
    if (!current() || journal.writeBlock !== undefined) return;
    const next = openOwnedPartDrafts(data.projectId, journal.expected.lifetime, previous);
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
  function schedule<T>(operation: () => Promise<T>, savesDocuments = true): Promise<T> {
    if (savesDocuments) queued++;
    notify();
    const result = tail
      .then(async () => {
        await journal.ready;
        if (!current() || journal.writeBlock !== undefined)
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
  const session = {
    legacyRoomMemory: isLegacyAuthoredProject(data),
    model,
    history,
    ready: journal.ready,
    drafts() {
      adoptPartDraftsOnFork();
      partDrafts ??= openOwnedPartDrafts(data.projectId, journal.expected.lifetime);
      return partDrafts.store;
    },
    /**
     * Parts among `changes` whose unsaved edit in this page would have to wait if the game took
     * them. A page that never opened its unsaved edits holds none, and they stay unopened.
     */
    draftClashes(changes: readonly ProjectChange[]): readonly string[] {
      return partDrafts?.store.clashes(changes) ?? [];
    },
    /** Unsaved edits this page holds, shown and waiting alike, without opening unopened drafts. */
    pendingDrafts(): readonly ProjectChange[] {
      return partDrafts ? [...partDrafts.store.changes(), ...partDrafts.store.waiting()] : [];
    },
    /**
     * Stores the unsaved edits this page holds and answers whether all of them are stored.
     * A page that opened none holds none.
     */
    async storeDrafts(): Promise<boolean> {
      if (!partDrafts) return true;
      try {
        await partDrafts.store.flush();
      } catch {
        return false;
      }
      const status = partDrafts.store.status();
      return !(status.conflict || status.error || status.pending);
    },
    /** Once the creator's edits are safe, end what still writes and report whether it was stored. */
    beforeHandOver(stop: () => Promise<boolean> | undefined): void {
      stops.push(stop);
    },
    /**
     * Save all that this page holds and close the project, because another page opens it. When
     * storage refuses any of it the project stays open and the answer is false.
     */
    async handOver(save: () => Promise<void> = () => session.flush()): Promise<boolean> {
      try {
        do await save();
        while (session.saveStatus().state === "pending");
      } catch (error) {
        console.error("Project save failed during handover:", error);
        return false;
      }
      if (stops.length) {
        if (!(await session.storeDrafts()) || session.saveStatus().state !== "saved") return false;
        const stored = await Promise.all(stops.map((stop) => stop()));
        if (stored.includes(false)) return false;
      }
      // The Agent can save a final message, and the creator can still type while it stops.
      if (!(await session.storeDrafts()) || session.saveStatus().state !== "saved") return false;
      session.dispose();
      return true;
    },
    partDraftBackup(projectId: ProjectId, lifetime: string) {
      if (projectId !== data.projectId || lifetime !== journal.expected.lifetime) return undefined;
      return partDrafts?.store.backupJournals();
    },
    hasFailedDraftSave(projectId: ProjectId, lifetime: string): boolean {
      if (projectId !== data.projectId || lifetime !== journal.expected.lifetime) return false;
      return (
        partDrafts !== undefined &&
        !partDrafts.store.isBlocked() &&
        !!partDrafts.store.status().error
      );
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
    /** Run the edit on the plan the project has when its turn arrives. */
    editPlan(label: string, edit: (current: ProjectSnapshot) => string) {
      return admission.schedule(async () => {
        const base = model.capture();
        const content = edit(base);
        if (content === base.read("world")?.content)
          return { status: "committed" as const, diagnostics };
        return admission.apply({
          proposal: model.propose(base, label, [{ key: "world", content }]),
          metadata: { label, origin: "logic", author: "creator", time: Date.now() },
        });
      });
    },
    async stage(changes: readonly ProjectChange[]) {
      const drafts = session.drafts();
      if (!drafts.isReady()) await drafts.ready;
      if (!current() || journal.writeBlock !== undefined)
        throw new Error(session.saveStatus().message || "Reopen this game before editing.");
      const world = changes.find((change) => change.key === "world");
      if (
        world &&
        typeof world.content === "string" &&
        sameWorldGameContent(session.workingSnapshot().read("world")?.content, world.content)
      ) {
        const before = model.capture().read("world")?.content;
        const edited = world.content;
        const result = await session.editPlan("Edit launches", (current) =>
          mergeWorldLaunches(before, current.read("world")?.content, edited),
        );
        if (result.status === "refused")
          throw new Error("Launch changes could not be saved. Try again.");
        const remaining = changes.filter((change) => change.key !== "world");
        if (remaining.length) drafts.stageTransaction(remaining);
        return result;
      }
      drafts.stageTransaction(changes);
      return { status: "draft" as const, diagnostics: [] };
    },
    update: admission.update,
    discardDrafts: admission.discardDrafts,
    get closed() {
      return !current();
    },
    get allowMissingRooms() {
      return data.roomGeneration === true;
    },
    setRoomGeneration(enabled: boolean) {
      return schedule(async () => {
        await journal.ready;
        if (!current() || journal.writeBlock !== undefined)
          throw new Error("Reopen this game before changing its settings.");
        if (data.roomGeneration === enabled) return;
        data.roomGeneration = enabled;
        diagnostics = prepareProjectEdit({
          model,
          proposal: model.propose(model.capture(), "Room generation", []),
          profileId: inspection.profileId,
          policy: { allowMissingRooms: enabled },
        }).diagnostics;
        journal.recordOperation({ kind: "roomGeneration", enabled });
        input.roomGenerationChanged?.(enabled);
        journal.captureSave(model.capture());
        notify();
      });
    },
    chats() {
      return readAgentChats(data.chats);
    },
    saveChats(chats: AgentChats | ((current: AgentChats) => AgentChats)) {
      return schedule(async () => {
        if (!current() || journal.writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        data.chats = readAgentChats(typeof chats === "function" ? chats(session.chats()) : chats);
        journal.recordOperation({ kind: "chats", chats: data.chats });
        journal.captureSave(model.capture(), undefined, false, true, true);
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
        if (!current() || journal.writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        const next = mutate(data.references ?? []);
        if (next === null) return null;
        data.references = next;
        journal.captureSave(model.capture());
        return next;
      });
    },
    /** The saved game's id; it changes when a built-in game becomes a remix. */
    get projectId() {
      return data.projectId;
    },
    get lifetime() {
      return journal.expected.lifetime;
    },
    get runToken() {
      return input.admission.runToken;
    },
    get pendingRestart() {
      return admission.pendingRestart;
    },
    get pendingChanges() {
      return queued > 0 || journal.captures().some((capture) => !capture.acknowledged);
    },
    restartWithChanges: admission.restartWithChanges,
    reenterRoom: admission.reenterRoom,
    submit: admission.submit,
    submitPreparedRoom: admission.submitPreparedRoom,
    undo: admission.undo,
    redo: admission.redo,
    restore: admission.restore,
    tag(name: string) {
      return schedule(async () => {
        if (!current() || journal.writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        const cursor = history.capture().cursor;
        if (cursor !== null) {
          history.tag(name, cursor);
          journal.recordOperation({ kind: "tag", name });
          journal.captureSave(model.capture());
        }
      });
    },
    renameTag(name: string, next: string | null) {
      return schedule(async () => {
        if (!current() || journal.writeBlock !== undefined)
          throw new Error("Project session was closed for writes.");
        history.renameTag(name, next);
        journal.recordOperation({ kind: "renameTag", name, next });
        journal.captureSave(model.capture());
      });
    },
    /**
     * Save all changes. With `acceptedOnly` a change that the project has not accepted yet is not
     * waited for: Re-enter room can wait for a game that itself waits at the door for this save.
     */
    async flush(acceptedOnly = false) {
      if (!current() || journal.writeBlock !== undefined)
        throw new Error(session.saveStatus().message || "Project session was closed.");
      if (!acceptedOnly && journal.sourceClaimsNeedCapture && journal.automaticWritesAllowed())
        await schedule(async () => {
          if (!journal.sourceClaimsNeedCapture) return;
          journal.recordOperation({ kind: "capture" });
          journal.captureSave(model.capture(), undefined, false, true, false, true);
        });
      let scheduled: Promise<unknown>;
      do {
        scheduled = documentTail;
        if (!acceptedOnly) await scheduled;
        await journal.flush();
        const status = journal.status();
        if (status.state !== "saved")
          throw new Error(status.message || "Project save is pending. Retry the save.");
      } while (!acceptedOnly && scheduled !== documentTail);
    },
    async prepareCheckpoint(revision?: string) {
      const status = session.saveStatus();
      const ready =
        current() &&
        journal.writeBlock === undefined &&
        checkpointResourcesReady() &&
        (revision === undefined
          ? admission.pendingAdmission === undefined
          : revision === model.capture().lastAdmissibleBuild!.identity.revision);
      if (
        !ready &&
        current() &&
        journal.writeBlock === undefined &&
        (!checkpointResourcesReady() || admission.pendingAdmission !== undefined)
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
        pendingRestart: admission.pendingRestart,
        pendingAdmission: admission.pendingAdmission !== undefined,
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
      return journal.saveStatus();
    },
    stopWrites(reason: "stale" | "removed" = "stale") {
      journal.stopWrites(reason);
    },
    async replay(operation: ProjectJournalOperation, image?: ProjectImage) {
      if (operation.kind === "capture") {
        const snapshot = model.capture();
        journal.captureSave(image ? { ...snapshot, lastAdmissibleBuild: image } : snapshot);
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
      return admission.apply({
        proposal:
          action?.proposal ??
          model.propose(model.capture(), operation.metadata.label, operation.changes),
        metadata: operation.metadata,
        action,
        // A 1.3.5 journal also names the number change that an Undo takes back.
        reviewedRenumbering: action === undefined ? operation.reviewedRenumbering : undefined,
        beforeRenumber: operation.beforeRenumber,
      });
    },
    discard() {
      let failure: unknown;
      try {
        journal.discard();
      } catch (error) {
        failure = error;
      } finally {
        session.dispose();
      }
      if (failure !== undefined) throw failure;
    },
    dispose() {
      journal.dispose(() => {
        disposePartDrafts();
        draftObservers.clear();
        disposed = true;
        epoch++;
      });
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
  if (
    updateChanges.length &&
    input.workingDocumentId === undefined &&
    journal.automaticWritesAllowed()
  )
    void admission
      .schedule(() =>
        admission.apply({
          proposal: model.propose(model.capture(), PROJECT_UPDATE_LABEL, updateChanges),
          metadata: {
            label: PROJECT_UPDATE_LABEL,
            origin: "logic",
            author: "creator",
            time: Date.now(),
          },
          automatic: true,
        }),
      )
      .catch(() => {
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
  storage: ProjectSessionStorage,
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
    // A draft can block a removal from the playable image while the project accepts it.
    // Replay has no drafts, so keep the exact image wherever it occurs, including the base.
    function acceptedImage() {
      const image = session.model.capture().lastAdmissibleBuild;
      if (
        capture.editorIntent === true ||
        (image?.identity.buildId === capture.identity.buildId && image.documentId === capture.image)
      )
        return image;
      return undefined;
    }
    let image = acceptedImage();
    for (const operation of capture.operations) {
      await session.replay(operation);
      image = acceptedImage() ?? image;
    }
    if (image === undefined)
      throw Object.assign(
        new Error("Project journal could not rebuild its exact accepted image."),
        { name: "ProjectJournalRefusalError" },
      );
    const snapshot = session.model.capture();
    if (rebuilt === undefined || image !== snapshot.lastAdmissibleBuild)
      await session.replay({ kind: "capture" }, image);
    if (rebuilt === undefined)
      throw Object.assign(new Error("Project journal has no accepted capture."), {
        name: "ProjectJournalRefusalError",
      });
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
