import { gameTestChanges } from "../../../src/agent/gameTestReview.ts";
/** Translate a detached whole-game tool result into one owned project proposal. */
import {
  mergeAgentTestChanges,
  sameNonTestDocuments,
} from "../../../src/authoring/projectTestsMerge.ts";
import { PROFILES, type AgiProfile } from "../../../src/runtime/profile.ts";
import { captureAgentWorkspace } from "../../../src/authoring/projectAgentCandidate.ts";
import {
  freeStateId,
  occupiedIds,
  sourceStateUse,
  type AllocationContext,
} from "../../../src/authoring/resourceAllocation.ts";
import { readBindingsDocument } from "../../../src/authoring/projectBindings.ts";
import { openContainer } from "../../../src/container/container.ts";
import { RESOURCE_KINDS } from "../../../src/types.ts";
import type { AgentSessionState } from "../../../src/agent/agentState.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import { StaleProposalError, type ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import { mergeDocumentDraft } from "../project/projectDocumentMerge.ts";
import { judgePartDraft, partBaseOf } from "../project/projectPartDraftRule.ts";
import { copyWorldLaunches } from "../project/projectWorld.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import { forkAgentState } from "./sessionState.ts";

/** The Agent's view of the documents in `snapshot`, which checks every change against them. */
function workspaceOf(snapshot: ProjectSnapshot, profileId: ProfileId, allowMissingRooms: boolean) {
  return captureAgentWorkspace({
    documents: snapshot.documents(),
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
      if (key === "world" || !merged.overlap) return [{ key, content: merged.content }];
    }
    throw new Error(
      `You and the room both changed ${documentLabel(key)}. Your version stays. Undo it and Retry, or discard.`,
    );
  });
}

/** What tells which numbers the game of `snapshot` uses. */
function numbersOf(snapshot: ProjectSnapshot, profile: AgiProfile): AllocationContext {
  return {
    container: openContainer(snapshot.lastAdmissibleBuild!.files(), { profile }),
    profile,
    dictionary: new Map(),
    bindings: readBindingsDocument(String(snapshot.read("bindings")?.content ?? "{}")),
  };
}

/**
 * Keep the numbers that a finished room started to use apart from those that the creator started to
 * use meanwhile: both took the lowest free ones. A flag or variable that the room's LOGIC knows
 * only by the room's own name moves to a free number. The room waits where its LOGIC has the number
 * itself, where both named the same resource, and at the door, where the game has its LOGIC already.
 */
function apartFromCreator(
  base: AllocationContext,
  current: AllocationContext,
  room: AllocationContext,
  changes: readonly ProjectChange[],
  atDoor: boolean,
): readonly ProjectChange[] {
  const named = changes.find(({ key }) => key === "bindings");
  const names = JSON.parse(String(named?.content ?? "{}")) as Record<
    string,
    { readonly kind: string; num: number }
  >;
  const moved = new Map<string, number>();
  for (const kind of [...RESOURCE_KINDS, "flag", "variable"] as const) {
    const state = kind === "flag" || kind === "variable";
    const used = (side: AllocationContext) =>
      state
        ? occupiedIds(side, kind, undefined, () => {})
        : new Set(Object.values(side.bindings).flatMap((b) => (b.kind === kind ? b.num : [])));
    const mine = used(current);
    const theirs = used(room);
    // The interpreter owns the lowest flags and variables, for every room.
    const shared = [...theirs].filter((num) => mine.has(num) && !(state && num < 32));
    const before = shared.length ? occupiedIds(base, kind, undefined, () => {}) : theirs;
    for (const num of shared) {
      if (before.has(num)) continue;
      const own = Object.entries(names).filter(
        ([name, { kind: is, num: at }]) =>
          is === kind && at === num && !(name in base.bindings) && !(name in current.bindings),
      );
      const free =
        state && !atDoor && own.length
          ? freeStateId({ ...current, bindings: names }, kind, { named: theirs, byNumber: false })
          : undefined;
      for (const [, binding] of own) binding.num = free ?? num;
      const byNumber = ({ key, content }: ProjectChange) => {
        if (!key.startsWith("logic:") || content === null) return false;
        if (typeof content !== "string") return true;
        const use = sourceStateUse(content, names, room.profile);
        return kind === "flag"
          ? use.indirectFlag || use.flags.has(num)
          : use.indirectVar || use.vars.has(num);
      };
      if (free === undefined || changes.some(byNumber))
        throw new Error(
          `You and the room both use ${state ? `${kind} ${num}` : documentLabel(`${kind}:${num}`)}. Your version stays. Undo it and Retry, or discard.`,
        );
      theirs.add(free);
      moved.set(`${kind}:${num}`, free);
    }
  }
  if (!moved.size) return changes;
  return changes.map((change) => {
    if (change === named) return { key: change.key, content: JSON.stringify(names) };
    if (change.key !== "tests" || typeof change.content !== "string") return change;
    // A stored test names a flag or variable by its number: `flag`, `flags`, `var` or `vars`.
    const content = JSON.stringify(JSON.parse(change.content), (field, value: unknown) => {
      const kind = /^(flag|var)s?$/.exec(field)?.[1]?.replace("var", "variable");
      for (const entry of [value].flat() as ({ id?: number } | null)[]) {
        const free = moved.get(`${kind}:${entry?.id}`);
        if (free !== undefined) entry!.id = free;
      }
      return value;
    });
    return { key: change.key, content };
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
  const { container, sources, authoring } = input.state;
  const profile = PROFILES[input.profileId];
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
      moved
        ? apartFromCreator(
            numbersOf(base, profile),
            numbersOf(current, profile),
            { container, profile, dictionary: sources.words, bindings: authoring.bindings },
            besideCreator(base, current, changes),
            room!.atDoor,
          )
        : changes,
      profile,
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
      if (attempt === 0 && error instanceof StaleProposalError) continue;
      throw error;
    }
  }
  throw new Error("The project changed again. Retry the task.");
}
