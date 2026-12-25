/** Live admission of accepted project edits into the running game. */
import { parseGameTests } from "../../../src/agent/gameTestFormat.ts";
import { projectDocumentId, type ProjectChange } from "../../../src/authoring/projectContent.ts";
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
import type {
  ProjectModel,
  ProjectProposal,
  ProjectSnapshot,
} from "../../../src/authoring/projectModel.ts";
import { projectRenumberingBetween } from "../../../src/authoring/projectRenumber.ts";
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
export interface ComputedRoomRemovalReview {
  readonly documentId: string;
  readonly cursor: string | null;
  readonly resources: readonly string[];
  readonly messages: readonly string[];
}
export interface ApplySessionEditOptions {
  readonly proposal: ProjectProposal;
  readonly metadata: ProjectCommitMetadata;
  readonly action?: ProjectHistoryAction | undefined;
  readonly preparedRoom?: boolean | undefined;
  readonly beforeCommit?: (() => void) | undefined;
  readonly updateMode?: "keep" | "reenter" | "update" | undefined;
  readonly reviewedComputedRoomJumps?: readonly string[] | undefined;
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
      mode?: "keep",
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
    input.draftStore()?.rebase(step(before), step(after), updated);
  }
  async function apply(options: ApplySessionEditOptions) {
    const {
      proposal,
      metadata,
      action,
      preparedRoom = false,
      beforeCommit,
      updateMode,
      reviewedComputedRoomJumps,
      launch,
      reviewedRenumbering: offeredRenumbering,
      beforeRenumber,
      renumberDraftVersion,
      automatic = false,
      updatedDrafts,
    } = options;
    let reviewedRenumbering = offeredRenumbering;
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
    if (
      documentChanges.every((change) => change.key === "tests") &&
      (documentChanges.length > 0 || (!preparedRoom && updateMode === undefined))
    ) {
      // Documents about the game save and undo independently of its executable build.
      const application = input.model.issueApplication(proposal);
      if (action === undefined) {
        prospectiveHistory = new ProjectHistory(sha256Hex, input.history.capture());
        prospectiveHistory.record(proposal.documents(), metadata);
      }
      beforeCommit?.();
      const before = input.model.capture();
      const snapshot = input.model.apply(application);
      rebaseDrafts(before, snapshot, updatedDrafts);
      if (action !== undefined) input.history.accept(action);
      else if (prospectiveHistory !== undefined) input.history.acceptRecorded(prospectiveHistory);
      else input.history.record(snapshot.documents(), metadata);
      input.recordOperation({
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
      input.captureSave(snapshot, undefined, false, true, true, automatic);
      return { status: "committed" as const, diagnostics: input.diagnostics() };
    }
    if (action !== undefined)
      reviewedRenumbering ??= projectRenumberingBetween(
        input.model.capture().documents(),
        proposal.documents(),
        PROFILES[input.profileId],
      );
    const beforeNumberDocuments = beforeRenumber?.length
      ? input.model.propose(proposal.base, "Edits before number change", beforeRenumber).documents()
      : undefined;
    const fence = {
      projectId: input.data.projectId,
      lifetime: input.lifetime,
      sessionEpoch: input.epoch(),
      workerRunToken: input.admission.runToken,
      generation: input.expected().generation,
    };
    const renumberStore = renumberDraftVersion === undefined ? undefined : input.draftStore();
    let prepareDrafts: (() => Promise<void>) | undefined;
    const edit = await prepareAndAdmitProjectEdit({
      model: input.model,
      proposal,
      profileId: input.profileId,
      allowMissingRooms: input.data.roomGeneration === true,
      reviewedComputedRoomJumps,
      reviewedRenumbering,
      drafts: input.removalDrafts(),
      current: () =>
        input.current() &&
        input.writeBlock() === undefined &&
        input.epoch() === fence.sessionEpoch &&
        input.lifetime === fence.lifetime &&
        input.admission.runToken === fence.workerRunToken &&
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
        if (updateMode === "keep" || updateMode === "reenter") {
          const admit = updateMode === "reenter" ? input.admission.reenter : input.admission.admit;
          if (admit === undefined)
            throw new Error("This game cannot restart its room. Choose Update.");
          return (async () => {
            if (prepareDrafts !== undefined) await prepareDrafts();
            let outcome: PreviewUpdateOutcome;
            do {
              if (!input.current() || input.writeBlock() !== undefined)
                throw new Error("Reopen this game before updating.");
              outcome =
                updateMode === "keep"
                  ? await input.admission.admit(compiled, documents, "keep")
                  : launch
                    ? await input.admission.reenter!(compiled, documents, launch)
                    : await admit(compiled, documents);
              if (outcome.status === "deferred") await boundary();
            } while (outcome.status === "deferred");
            return outcome;
          })();
        }
        return preparedRoom && input.admission.admitPreparedRoom
          ? input.admission.admitPreparedRoom(compiled, documents)
          : input.admission.admit(compiled, documents, undefined, launch);
      },
    }).catch((cause: unknown) => {
      if (prepareDrafts !== undefined) renumberStore?.cancelRenumber();
      throw cause;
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
        (outcome !== undefined &&
          !["committed", "unchanged"].includes(outcome.status) &&
          !(updateMode === "update" && outcome.status === "deferred")))
    ) {
      if (prepareDrafts !== undefined) renumberStore?.cancelRenumber();
      input.setDiagnostics(prepared.diagnostics);
      input.notify();
      return {
        ...(plainOutcomeReason(outcome) ?? { status: "diagnostics" as const }),
        diagnostics: prepared.diagnostics,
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
    input.setDiagnostics(prepared.diagnostics);
    const before = input.model.capture();
    const snapshot = input.model.apply(prepared.application);
    input.noteAcceptedChanges(changes);
    rebaseDrafts(before, snapshot, updatedDrafts);
    if (action !== undefined) input.history.accept(action);
    else if (prospectiveHistory !== undefined) input.history.acceptRecorded(prospectiveHistory);
    else input.history.record(snapshot.documents(), metadata);
    input.recordOperation({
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
          if (outcome.status === "restartRequired") pendingRestart = restartFor(outcome);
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
      return input.schedule(() =>
        apply({
          proposal: input.model.propose(input.model.capture(), "Update game", changes),
          metadata: { label: "Update game", origin: "logic", author: "creator", time: Date.now() },
          updateMode: restartRoom ? "reenter" : reviewedRenumbering ? "keep" : "update",
          launch,
          reviewedRenumbering,
          beforeRenumber,
          renumberDraftVersion,
          updatedDrafts: changes.map(({ key }) => key),
        }),
      );
    },
    restartWithChanges() {
      return input.schedule(() => activate("restart"));
    },
    reenterRoom() {
      return input.schedule(() => activate("reenter"));
    },
    submit(
      edit: { proposal: ProjectProposal; beforeCommit?: () => void } & Omit<
        ProjectCommitMetadata,
        "time"
      >,
    ) {
      return input.schedule(() =>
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
      return input.schedule(() =>
        apply({
          proposal,
          metadata: { ...metadata, time: Date.now() },
          preparedRoom: true,
          beforeCommit,
        }),
      );
    },
    undo(review?: ComputedRoomRemovalReview) {
      return input.schedule(async () => {
        if (input.draftStore()?.undo()) return { status: "draft" as const, diagnostics: [] };
        const action = input.history.undo(input.model);
        if (action === undefined) return undefined;
        if (action.proposal.changes().every((change) => change.key === "tests"))
          return apply({
            proposal: action.proposal,
            metadata: { label: "Undo", origin: "history", author: "creator", time: Date.now() },
            action,
          });
        const capture = input.model.capture();
        const prepared = prepareProjectEdit({
          model: input.model,
          proposal: action.proposal,
          profileId: input.profileId,
          policy: {
            allowMissingRooms: input.data.roomGeneration === true,
            reviewedRenumbering: projectRenumberingBetween(
              capture.documents(),
              action.proposal.documents(),
              PROFILES[input.profileId],
            ),
          },
          drafts: input.removalDrafts(),
        });
        const errors = prepared.diagnostics.filter((d) => d.severity === "error");
        if (
          review &&
          (review.documentId !== capture.documentId ||
            review.cursor !== input.history.capture().cursor ||
            prepared.removedResources.length !== review.resources.length ||
            !prepared.removedResources.every((key) => review.resources.includes(key)))
        )
          throw new Error("This Undo changed. Choose Undo again to review it.");
        if (!review && errors.length && errors.every((d) => d.code === "computed-room-jump")) {
          return {
            status: "reviewRequired" as const,
            review: {
              documentId: capture.documentId,
              cursor: input.history.capture().cursor,
              resources: prepared.removedResources,
              messages: errors.map((d) => d.message),
            },
          };
        }
        return apply({
          proposal: action.proposal,
          metadata: { label: "Undo", origin: "history", author: "creator", time: Date.now() },
          action,
          reviewedComputedRoomJumps: review?.resources,
        });
      });
    },
    redo() {
      return input.schedule(async () => {
        if (input.draftStore()?.redo()) return { status: "draft" as const, diagnostics: [] };
        if (input.draftStore()?.status().canUndo) return undefined;
        const action = input.history.redo(input.model);
        return action === undefined
          ? undefined
          : apply({
              proposal: action.proposal,
              metadata: { label: "Redo", origin: "history", author: "creator", time: Date.now() },
              action,
            });
      });
    },
    restore(id: string) {
      return input.schedule(() => {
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
