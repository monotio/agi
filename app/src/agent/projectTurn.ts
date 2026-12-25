import { gameTestChanges } from "../../../src/agent/gameTestReview.ts";
/** Translate a detached whole-game tool result into one owned project proposal. */
import {
  mergeAgentTestChanges,
  sameNonTestDocuments,
} from "../../../src/authoring/projectTestsMerge.ts";
import { PROFILES } from "../../../src/runtime/profile.ts";
import { ProjectDraft } from "../../../src/authoring/projectDraft.ts";
import { captureAgentWorkspace } from "../../../src/authoring/projectAgentCandidate.ts";
import type { AgentSessionState } from "../../../src/agent/agentState.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import type { ProjectChange, ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { mergeDocumentDraft } from "../project/projectDocumentMerge.ts";
import { judgePartDraft, partBaseOf } from "../project/projectPartDraftRule.ts";
import { copyWorldLaunches } from "../project/projectWorld.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import { forkAgentState } from "./sessionState.ts";

/** The Agent's view of the documents in `snapshot`, which checks every change against them. */
function workspaceOf(snapshot: ProjectSnapshot, profileId: ProfileId, allowMissingRooms: boolean) {
  return captureAgentWorkspace({
    draft: new ProjectDraft(snapshot.documents()),
    files: Object.fromEntries(snapshot.lastAdmissibleBuild!.files()),
    profileId,
    allowMissingRooms,
  });
}

/** Background tasks start from the current documents, including recent editor typing. */
export function refreshProjectAgent(
  session: ProjectSession,
  state: AgentSessionState,
  profileId: ProfileId,
): ProjectSnapshot {
  const base = session.model.capture();
  Object.assign(
    state,
    workspaceOf(base, profileId, session.allowMissingRooms).openToolState().state,
  );
  state.readCommittedTests = () => session.model.capture().read("tests")?.content;
  state.finishTestsBase = base.read("tests")?.content ?? null;
  return base;
}
/** What an Agent's tools changed since `base`, valid as a whole on those documents. */
export function validateAgentState(
  base: ProjectSnapshot,
  state: AgentSessionState,
  profileId: ProfileId,
  allowMissingRooms: boolean,
) {
  const candidate = workspaceOf(base, profileId, allowMissingRooms).openToolState();
  Object.assign(candidate.state, forkAgentState(state));
  return candidate.finish("Authored room").changes();
}

/** Whether the creator and the room each gave a new name to the same flag, variable or resource. */
function sameSlotNamed(before: ProjectContent | undefined, mine: string, room: string): boolean {
  type Names = Record<string, { readonly kind: string; readonly num: number }>;
  const names = (text: unknown) => JSON.parse(String(text ?? "{}")) as Names;
  const [old, own, theirs] = [names(before), names(mine), names(room)];
  const slots = (side: Names, other: Names) =>
    Object.entries(side)
      .filter(([name]) => !(name in old) && !(name in other))
      .map(([, { kind, num }]) => `${kind}:${num}`);
  const taken = new Set(slots(own, theirs));
  return slots(theirs, own).some((slot) => taken.has(slot));
}

/**
 * What a finished room changes in the project as it is now, beside what the creator changed since
 * the room was started. Documents without an editor of their own merge entry by entry, as unsaved
 * edits do. Where both changed the same part the creator's version stays: in the plan only that
 * entry, elsewhere the room waits, because its LOGIC was written for its own version.
 */
function besideCreator(
  base: ProjectSnapshot,
  current: ProjectSnapshot,
  room: readonly ProjectChange[],
): ProjectChange[] {
  return room.flatMap((change) => {
    const { key, content } = change;
    if (key === "tests") return [change];
    const before = base.read(key)?.content;
    const mine = current.read(key)?.content;
    const verdict = judgePartDraft({
      key,
      base: partBaseOf(before),
      game: content ?? undefined,
      draft: mine ?? null,
    });
    if (verdict === "remove") return [change];
    if (verdict === "hidden" || verdict === "keep") return [];
    if (verdict === "merge" && typeof content === "string" && typeof mine === "string") {
      const theirs = key === "world" ? copyWorldLaunches(content, mine) : content;
      const merged = mergeDocumentDraft(key, { content: before }, theirs, mine);
      const overlap =
        merged.overlap || (key === "bindings" && sameSlotNamed(before, mine, content));
      if (key === "world" || !overlap) return [{ key, content: merged.content }];
    }
    throw new Error(
      `You and the room both changed ${documentLabel(key)}. Your version stays. Undo it and Retry, or discard.`,
    );
  });
}

export async function submitAgentState(input: {
  session: ProjectSession;
  base: ProjectSnapshot;
  state: AgentSessionState;
  profileId: ProfileId;
  label: string;
  chatId?: string;
  messageId?: string;
  /**
   * A finished room, by what validateAgentState found: it may join a project that the creator
   * changed meanwhile. `atDoor` is one that the running game waits for; with `checkOnly` nothing
   * is submitted yet.
   */
  room?: {
    readonly changes: readonly ProjectChange[];
    readonly atDoor: boolean;
    readonly checkOnly?: boolean;
  };
}) {
  const { session, base, room } = input;
  const changes =
    room?.changes ??
    validateAgentState(base, input.state, input.profileId, session.allowMissingRooms);
  if (!changes.length) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = session.model.capture();
    const moved = !sameNonTestDocuments(base.documents(), current.documents());
    if (moved && !room)
      throw new Error(
        "The project changed while the agent worked. Retry the task with its current documents.",
      );
    const merged = mergeAgentTestChanges(
      base.documents(),
      current.documents(),
      moved ? besideCreator(base, current, changes) : changes,
      PROFILES[input.profileId],
    );
    if (!merged.length) return;
    // The game at the door goes on with the bytes it has, so the project must still have them too.
    if (
      room?.atDoor &&
      current.lastAdmissibleBuild!.identity.revision !== base.lastAdmissibleBuild!.identity.revision
    )
      throw new Error(
        "You changed the game while it waited for this room. Undo or Redo that change and Retry, or discard.",
      );
    if (moved)
      workspaceOf(current, input.profileId, session.allowMissingRooms).propose(input.label, merged);
    const requireCreatorReview = () => {
      const latest = session.model.capture();
      const latestChanges = mergeAgentTestChanges(
        base.documents(),
        latest.documents(),
        changes,
        PROFILES[input.profileId],
      );
      const tests = latestChanges.find((change) => change.key === "tests");
      if (!tests) return;
      let needsReview: boolean;
      try {
        needsReview =
          gameTestChanges(
            latest.read("tests")?.content,
            tests.content,
            PROFILES[input.profileId],
          ).some((change) => change.kind !== "added") ||
          gameTestChanges(
            base.read("tests")?.content,
            changes.find((change) => change.key === "tests")?.content,
            PROFILES[input.profileId],
          ).some((change) => change.kind !== "added");
      } catch {
        needsReview = true;
      }
      if (needsReview)
        throw new Error(
          "Existing test edits need creator review. Open Tests in the workspace to review this change.",
        );
    };
    requireCreatorReview();
    if (room?.checkOnly) return;
    try {
      return await (room?.atDoor ? session.submitPreparedRoom : session.submit)({
        proposal: session.model.propose(current, input.label, merged),
        beforeCommit: requireCreatorReview,
        label: `AI: ${input.label}`,
        origin: "agent",
        author: "agent",
        ...(input.chatId === undefined
          ? {}
          : { chatId: input.chatId, messageId: input.messageId! }),
      });
    } catch (error) {
      if (attempt === 0 && error instanceof Error && error.message === "Project changes are stale.")
        continue;
      throw error;
    }
  }
  throw new Error("The project changed again. Retry the task.");
}
