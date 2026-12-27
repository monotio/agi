/** Live admission of accepted project edits into the running game. */
import { parseGameTests } from "../../../src/agent/gameTestFormat.ts";
import {
  projectDocumentId,
  sameProjectContent,
  type ProjectChange,
} from "../../../src/authoring/projectContent.ts";
import type { ProjectDocumentsCompile } from "../../../src/authoring/projectDocuments.ts";
import {
  prepareProjectEdit,
  type PreparedProjectEdit,
  type ReviewedRenumbering,
} from "../../../src/authoring/projectEdit.ts";
import {
  ProjectHistory,
  type ProjectHistoryAction,
} from "../../../src/authoring/projectHistory.ts";
import type { ProjectCommitMetadata } from "../../../src/authoring/projectHistoryData.ts";
import {
  StaleProposalError,
  type ProjectApplication,
  type ProjectModel,
  type ProjectProposal,
  type ProjectSnapshot,
} from "../../../src/authoring/projectModel.ts";
import { sameNonTestDocuments } from "../../../src/authoring/projectTestsMerge.ts";
import { sha256Hex } from "../../../src/crypto.ts";
import type { ProjectId } from "../../../src/gameIdentity.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import type { RoomLaunchRequest } from "../worker/roomLaunch.ts";
import type { PreviewUpdateOutcome } from "../worker/workerProtocol.ts";
import type { CachedGameData } from "./gameTypes.ts";
import type { ProjectJournalOperation } from "./projectJournalReplay.ts";
import type { ProjectSessionWriteBlock } from "./projectSessionJournal.ts";
import type { ProjectCommitRequest } from "./gameStorage.ts";
import type { openProjectDrafts } from "./projectPartDrafts.ts";
import { prepareAndAdmitProjectEdit } from "./projectWritePipeline.ts";

export interface PendingProjectRestart {
  readonly action: "restart" | "reenter";
  readonly reason: string;
}
export interface ApplySessionEditOptions {
  readonly proposal: ProjectProposal;
  readonly metadata: ProjectCommitMetadata;
  readonly action?: ProjectHistoryAction | undefined;
  readonly preparedRoom?: boolean | undefined;
  readonly beforeCommit?: (() => void) | undefined;
  readonly updateMode?: "reenter" | "update" | undefined;
  readonly launch?: RoomLaunchRequest | undefined;
  readonly reviewedRenumbering?: ReviewedRenumbering | undefined;
  readonly beforeRenumber?: readonly ProjectChange[] | undefined;
  readonly renumberDraftVersion?: number | undefined;
  readonly automatic?: boolean | undefined;
  /** The parts an Update writes from the creator's unsaved edits. */
  readonly updatedDrafts?: readonly string[] | undefined;
}

type PersistenceState = "saved" | "pending" | "saving" | "failed" | "conflict";
interface PendingAdmission {
  readonly image: ProjectDocumentsCompile;
  readonly preparedRoom: boolean;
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

export function createProjectSessionAdmission(input: {
  readonly model: ProjectModel;
  readonly history: ProjectHistory;
  readonly data: CachedGameData;
  readonly openedProjectId: ProjectId;
  readonly profileId: ProfileId;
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
  readonly boundary?: (() => Promise<void>) | undefined;
  readonly ready: () => Promise<boolean>;
  readonly current: () => boolean;
  readonly writeBlock: () => ProjectSessionWriteBlock | undefined;
  readonly epoch: () => number;
  readonly expected: () => NonNullable<ProjectCommitRequest["expected"]>;
  readonly forkId: () => CachedGameData["projectId"] | undefined;
  readonly persistenceState: () => PersistenceState;
  readonly versions: (snapshot: ProjectSnapshot) => {
    key: string;
    version: number;
  }[];
  readonly schedule: <T>(operation: () => Promise<T>, savesDocuments?: boolean) => Promise<T>;
  readonly draftStore: () => ReturnType<typeof openProjectDrafts> | undefined;
  readonly removalDrafts: () => { key: string; content: string | Uint8Array }[];
  readonly recordOperation: (operation: ProjectJournalOperation) => void;
  readonly captureSave: (
    snapshot: ProjectSnapshot,
    outcome?: PreviewUpdateOutcome,
    nativeInstalled?: boolean,
    save?: boolean,
    documentOnly?: boolean,
    automatic?: boolean,
  ) => void;
  readonly noteAcceptedChanges: (changes: readonly ProjectChange[]) => void;
  readonly checkpointNeeded: () => void;
  readonly notify: () => void;
  readonly diagnostics: () => PreparedProjectEdit["diagnostics"];
  readonly setDiagnostics: (diagnostics: PreparedProjectEdit["diagnostics"]) => void;
}) {
  let pendingRestart: PendingProjectRestart | null = null;
  let pendingAdmission: PendingAdmission | undefined;
  let admissionTail: Promise<void> | undefined;
  /** The edit version when the running operation was asked for. Edits made since are later. */
  let pressed: number | undefined;
  function schedule<T>(operation: () => Promise<T>): Promise<T> {
    const version = input.draftStore()?.editVersion() ?? 0;
    return input.schedule(() => {
      pressed = version;
      return operation();
    });
  }
  const boundary = () =>
    input.boundary?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 50));

  /** Each unsaved edit is judged against its own part of the game before and after a change. */
  function rebaseDrafts(
    before: ProjectSnapshot,
    after: ProjectSnapshot,
    updated: readonly string[] | undefined,
  ): void {
    const step = (snapshot: ProjectSnapshot) => ({
      documentId: snapshot.documentId,
      world: snapshot.read("world")?.content,
      read: (key: string) => snapshot.read(key)?.content,
    });
    input.draftStore()?.rebase(step(before), step(after), updated, pressed);
  }
  async function apply(options: ApplySessionEditOptions) {
    const {
      proposal,
      metadata,
      action,
      preparedRoom = false,
      beforeCommit,
      updateMode,
      launch,
      reviewedRenumbering,
      beforeRenumber,
      renumberDraftVersion,
      automatic = false,
      updatedDrafts,
    } = options;
    await input.ready();
    beforeCommit?.();
    if (!input.current() || input.persistenceState() === "conflict")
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
        PROFILES[input.profileId],
      );
    function publish(application: ProjectApplication, changes: readonly ProjectChange[]) {
      const before = input.model.capture();
      const snapshot = input.model.apply(application);
      input.noteAcceptedChanges(changes);
      if (action !== undefined) input.history.accept(action);
      else if (prospectiveHistory !== undefined) input.history.acceptRecorded(prospectiveHistory);
      else input.history.record(snapshot.documents(), metadata);
      rebaseDrafts(before, snapshot, updatedDrafts);
      input.recordOperation({
        kind: "edit",
        ...(reviewedRenumbering === undefined ? {} : { reviewedRenumbering }),
        ...(beforeRenumber === undefined ? {} : { beforeRenumber }),
        changes: changes.map((change) => ({ ...change, version: snapshot.version(change.key) })),
        metadata,
        ...(action === undefined
          ? {}
          : { action: { direction: action.direction, target: action.target } }),
      });
      return snapshot;
    }
    const returning = action ? "version" : metadata.origin === "history" ? "change" : undefined;
    const documentsOnly =
      updateMode !== "reenter" &&
      // Update also carries out a restart that waits.
      (updateMode === undefined || pendingRestart === null) &&
      (documentChanges.length > 0 || (!preparedRoom && updateMode === undefined)) &&
      documentChanges.every(({ key }) => key === "world" || key === "tests");
    // A discarded draft or a change to AI rooms can make an earlier edit playable.
    const plan =
      documentsOnly && documentChanges.some(({ key }) => key === "world")
        ? prepareProjectEdit({
            model: input.model,
            proposal,
            profileId: input.profileId,
            policy: { allowMissingRooms: input.data.roomGeneration === true, returning },
            drafts: input.removalDrafts(),
          })
        : undefined;
    if (
      documentsOnly &&
      (!plan?.compiled ||
        plan.compiled.build.identity.buildId ===
          proposal.base.lastAdmissibleBuild?.identity.buildId)
    ) {
      const application = plan?.application ?? input.model.issueApplication(proposal);
      if (action === undefined) {
        prospectiveHistory = new ProjectHistory(sha256Hex, input.history.capture());
        prospectiveHistory.record(application.proposal.documents(), metadata);
      }
      beforeCommit?.();
      if (plan) input.setDiagnostics(plan.diagnostics);
      if (updateMode && plan?.status === "diagnostics") {
        input.notify();
        return { status: "diagnostics" as const, diagnostics: plan.diagnostics };
      }
      const snapshot = publish(application, plan?.proposal.changes() ?? documentChanges);
      input.captureSave(snapshot, undefined, false, true, true, automatic);
      return {
        status: plan?.status === "diagnostics" ? ("diagnostics" as const) : ("committed" as const),
        diagnostics: input.diagnostics(),
      };
    }
    const beforeNumberDocuments = beforeRenumber?.length
      ? input.model.propose(proposal.base, "Edits before number change", beforeRenumber).documents()
      : undefined;
    // MAIN verifies the run token, including a Restart confirmed during this admission.
    const fence = {
      projectId: input.data.projectId,
      lifetime: input.lifetime,
      sessionEpoch: input.epoch(),
      generation: input.expected().generation,
    };
    const renumberStore = renumberDraftVersion === undefined ? undefined : input.draftStore();
    let prepareDrafts: (() => Promise<void>) | undefined;
    const edit = await prepareAndAdmitProjectEdit({
      model: input.model,
      proposal,
      profileId: input.profileId,
      allowMissingRooms: input.data.roomGeneration === true,
      returning,
      reviewedRenumbering,
      drafts: input.removalDrafts(),
      current: () =>
        input.current() &&
        input.writeBlock() === undefined &&
        input.epoch() === fence.sessionEpoch &&
        input.lifetime === fence.lifetime &&
        // The first save may finish this session's catalog fork while an
        // admitted edit waits. Its new body has its own generation counter.
        ((input.data.projectId === fence.projectId &&
          input.expected().generation >= fence.generation) ||
          (fence.projectId === input.openedProjectId && input.data.projectId === input.forkId())),
      preflight(preparedEdit) {
        beforeCommit?.();
        if (action === undefined) {
          prospectiveHistory = new ProjectHistory(sha256Hex, input.history.capture());
          const prospective = prospectiveHistory;
          if (beforeNumberDocuments)
            prospective.record(beforeNumberDocuments, {
              ...metadata,
              label: "Edits before number change",
            });
          // Record the candidate as prepared: preparation may transform the
          // proposal (for example pruning Launches of a removed room), and a
          // history failure must refuse the edit before any admission attempt.
          const documents = preparedEdit.proposal.documents();
          const recorded = prospective.record(documents, metadata);
          if (
            renumberStore !== undefined &&
            renumberDraftVersion !== undefined &&
            reviewedRenumbering !== undefined &&
            recorded !== null
          ) {
            const { key, number } = reviewedRenumbering;
            const operation = {
              from: key,
              to: `${key.split(":")[0]}:${number}`,
              commit: recorded.id,
              before: proposal.base.documentId,
              after: projectDocumentId(documents, sha256Hex),
            };
            prepareDrafts = () => renumberStore.prepareRenumber(operation, renumberDraftVersion);
          }
        }
      },
      admit: (compiled, documents) => {
        beforeCommit?.();
        const { reenter } = input.admission;
        if (updateMode === "reenter" && reenter === undefined)
          throw new Error("This game cannot restart its room. Choose Update.");
        const admit = async (): Promise<PreviewUpdateOutcome> => {
          if (updateMode === "reenter") {
            let outcome: PreviewUpdateOutcome;
            do {
              if (!input.current() || input.writeBlock() !== undefined)
                throw new Error("Reopen this game before updating.");
              outcome = launch
                ? await reenter!(compiled, documents, launch)
                : await reenter!(compiled, documents);
              if (outcome.status === "deferred") await boundary();
            } while (outcome.status === "deferred");
            return outcome;
          }
          return preparedRoom && input.admission.admitPreparedRoom
            ? input.admission.admitPreparedRoom(compiled, documents)
            : input.admission.admit(compiled, documents, launch);
        };
        return prepareDrafts === undefined ? admit() : prepareDrafts().then(admit);
      },
    }).catch((cause: unknown) => {
      if (prepareDrafts !== undefined) renumberStore?.cancelRenumber();
      throw cause;
    });
    const { prepared, changes } = edit;
    // The way back is always open. A game that cannot follow restarts.
    const outcome =
      returning && edit.outcome?.status === "refused"
        ? { ...edit.outcome, status: "restartRequired" as const, reason: "" }
        : edit.outcome;
    beforeCommit?.();
    if (
      updateMode !== undefined &&
      (prepared.compiled === undefined ||
        (outcome !== undefined &&
          !["committed", "unchanged"].includes(outcome.status) &&
          !(updateMode === "update" && outcome.status === "deferred") &&
          !(reviewedRenumbering && outcome.status === "restartRequired")))
    ) {
      if (prepareDrafts !== undefined) renumberStore?.cancelRenumber();
      input.setDiagnostics(prepared.diagnostics);
      input.notify();
      return {
        ...(plainOutcomeReason(outcome) ?? { status: "diagnostics" as const }),
        diagnostics: prepared.diagnostics,
      };
    }
    if (outcome?.status === "refused")
      return { ...plainOutcomeReason(outcome), diagnostics: prepared.diagnostics };
    const hadPendingActivation = pendingRestart !== null || pendingAdmission !== undefined;
    if (outcome?.status === "restartRequired") pendingRestart = restartFor(outcome);
    else if (prepared.compiled !== undefined) pendingRestart = null;
    if (prepared.compiled !== undefined)
      pendingAdmission =
        outcome?.status === "deferred" ? { image: prepared.compiled, preparedRoom } : undefined;
    input.setDiagnostics(prepared.diagnostics);
    const before = input.model.capture();
    const snapshot = publish(prepared.application, changes);
    if (
      (outcome?.status === "committed" || outcome?.status === "unchanged") &&
      (before.lastAdmissibleBuild!.identity.revision !==
        snapshot.lastAdmissibleBuild!.identity.revision ||
        hadPendingActivation ||
        updateMode === "reenter")
    ) {
      input.checkpointNeeded();
    }
    input.captureSave(snapshot, outcome, preparedRoom, true, false, automatic);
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
      restarted: outcome?.replacementRunToken !== undefined,
      diagnostics: prepared.diagnostics,
    };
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
      while (
        input.current() &&
        input.writeBlock() === undefined &&
        pendingAdmission !== undefined
      ) {
        await boundary();
        await input.schedule(async () => {
          const pending = pendingAdmission;
          if (!input.current() || input.writeBlock() !== undefined || pending === undefined) return;
          const before = input.model.capture();
          const outcome = await (pending.preparedRoom && input.admission.admitPreparedRoom
            ? input.admission.admitPreparedRoom(pending.image, input.versions(before))
            : input.admission.admit(pending.image, input.versions(before)));
          if (!input.current() || input.writeBlock() !== undefined || pendingAdmission !== pending)
            return;
          if (outcome.status === "deferred") return;
          pendingAdmission = undefined;
          // The project has the change already, so a game that cannot take it restarts.
          if (outcome.status === "restartRequired" || outcome.status === "refused")
            pendingRestart = restartFor(outcome);
          if (outcome.status === "committed" || outcome.status === "unchanged") {
            input.checkpointNeeded();
            input.captureSave(before, outcome, false, false);
          }
          input.notify();
        }, false);
      }
    } catch (cause) {
      if (input.current() && input.writeBlock() === undefined) {
        pendingAdmission = undefined;
        pendingRestart = {
          action: "restart",
          reason: cause instanceof Error ? cause.message : String(cause),
        };
        input.notify();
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
    if (!input.current() || input.persistenceState() === "conflict")
      throw new Error("Project session is closed for writes.");
    if (pendingRestart === null) return undefined;
    const before = input.model.capture();
    const prepared = prepareProjectEdit({
      model: input.model,
      proposal: input.model.propose(before, mode === "restart" ? "Restart" : "Re-enter room", []),
      profileId: input.profileId,
      policy: { allowMissingRooms: input.data.roomGeneration === true },
    });
    if (prepared.compiled === undefined)
      return { status: "diagnostics" as const, diagnostics: prepared.diagnostics };
    const admit = mode === "restart" ? input.admission.restart : input.admission.reenter;
    if (admit === undefined) throw new Error("The running game cannot use this action.");
    let outcome: PreviewUpdateOutcome;
    do {
      if (!input.current() || input.writeBlock() !== undefined)
        throw new Error("Project session was closed for writes.");
      outcome = await admit(prepared.compiled, input.versions(before));
      if (!input.current() || input.writeBlock() !== undefined)
        throw new Error("Project action was superseded.");
      if (outcome.status === "deferred") await boundary();
    } while (outcome.status === "deferred");
    if (
      !input.current() ||
      input.writeBlock() !== undefined ||
      !sameNonTestDocuments(before.documents(), input.model.capture().documents())
    )
      throw new Error("Project restart was superseded.");
    if (outcome.status === "committed" || outcome.status === "unchanged") {
      pendingRestart = null;
      const latest = input.model.capture();
      const application =
        latest.documentId === before.documentId
          ? prepared.application
          : prepareProjectEdit({
              model: input.model,
              proposal: input.model.propose(latest, "Restart", []),
              profileId: input.profileId,
              policy: { allowMissingRooms: input.data.roomGeneration === true },
            }).application;
      input.checkpointNeeded();
      input.captureSave(input.model.apply(application), outcome);
    }
    if (outcome.status === "restartRequired") {
      pendingRestart = restartFor(outcome);
      input.notify();
    }
    return outcome;
  }

  return {
    get pendingRestart() {
      return pendingRestart;
    },
    get pendingAdmission() {
      return pendingAdmission;
    },
    apply,
    schedule,
    retryAdmission,
    activate,
    /** Without a restart, the room (or the launch) starts only when the changes need it to. */
    update(
      changes: readonly ProjectChange[],
      restartRoom = false,
      launch?: RoomLaunchRequest,
      reviewedRenumbering?: ReviewedRenumbering,
    ) {
      const drafts = reviewedRenumbering === undefined ? undefined : input.draftStore();
      const renumberDraftVersion = drafts?.editVersion();
      const beforeRenumber = drafts?.changes();
      const asked = input.model.capture();
      return schedule(() => {
        const base = input.model.capture();
        // An edit written over a part that the Agent changed since would take that change out. An
        // Update starts over by itself, and Change number shows this.
        for (const { key } of changes)
          if (!sameProjectContent(asked.read(key)?.content, base.read(key)?.content))
            throw new StaleProposalError("This part changed. Open Change number again.");
        return apply({
          proposal: input.model.propose(base, "Update game", changes),
          metadata: { label: "Update game", origin: "logic", author: "creator", time: Date.now() },
          updateMode: restartRoom ? "reenter" : "update",
          launch,
          reviewedRenumbering,
          beforeRenumber,
          renumberDraftVersion,
          updatedDrafts: changes.map(({ key }) => key),
        });
      });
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
        apply({
          proposal: edit.proposal,
          metadata: {
            label: edit.label,
            origin: edit.origin,
            author: edit.author,
            time: Date.now(),
            ...(edit.chatId === undefined
              ? {}
              : { chatId: edit.chatId, messageId: edit.messageId! }),
          },
          beforeCommit: edit.beforeCommit,
        }),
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
        apply({
          proposal,
          metadata: { ...metadata, time: Date.now() },
          preparedRoom: true,
          beforeCommit,
        }),
      );
    },
    /**
     * Take back the latest step, an edit that waits or a version of the game. After a reopen the
     * edits that wait go first, the one to `part` before the others.
     */
    undo(part?: string) {
      return schedule(async () => {
        const drafts = input.draftStore();
        await drafts?.ready;
        const edited = drafts?.next("undo") === "edit";
        const action = edited ? undefined : input.history.undo(input.model);
        if (action === undefined && drafts?.undo(part, !edited))
          return { status: "draft" as const, diagnostics: [] };
        return action === undefined
          ? undefined
          : apply({
              proposal: action.proposal,
              metadata: { label: "Undo", origin: "history", author: "creator", time: Date.now() },
              action,
            });
      });
    },
    redo() {
      return schedule(async () => {
        const drafts = input.draftStore();
        await drafts?.ready;
        const next = drafts === undefined ? "version" : drafts.next("redo");
        if (next === "edit" && (await drafts?.redo()))
          return { status: "draft" as const, diagnostics: [] };
        const action = next === "version" ? input.history.redo(input.model) : undefined;
        return action === undefined
          ? undefined
          : apply({
              proposal: action.proposal,
              metadata: { label: "Redo", origin: "history", author: "creator", time: Date.now() },
              action,
            });
      });
    },
    /** Discard the edits made until now, after what is under way. False when Undo could not. */
    discardDrafts() {
      return schedule(async () => (await input.draftStore()?.discard(pressed)) ?? true);
    },
    restore(id: string) {
      return schedule(() => {
        const metadata = { label: "Restore", author: "creator" as const, time: Date.now() };
        const action = input.history.restore(input.model, id, metadata);
        return apply({
          proposal: action.proposal,
          metadata: { ...metadata, origin: "history" },
          action,
        });
      });
    },
  };
}
