import { gameTestChanges } from "../../../src/agent/gameTestReview.ts";
/** Translate a detached whole-game tool result into one owned project proposal. */
import {
  mergeAgentTestChanges,
  sameNonTestDocuments,
} from "../../../src/authoring/projectTestsMerge.ts";
import { PROFILES, type AgiProfile } from "../../../src/runtime/profile.ts";
import {
  AgentCandidateError,
  captureAgentWorkspace,
} from "../../../src/authoring/projectAgentCandidate.ts";
import {
  freeStateId,
  numbersInText,
  occupiedIds,
  sourceStateUse,
  type AllocationContext,
} from "../../../src/authoring/resourceAllocation.ts";
import { readBindingsDocument } from "../../../src/authoring/projectBindings.ts";
import { compileProjectLogic } from "../../../src/authoring/projectLogic.ts";
import { projectLogicReader } from "../../../src/authoring/projectLogicText.ts";
import { openContainer, readableResources } from "../../../src/container/container.ts";
import { projectPlan } from "../../../src/authoring/world.ts";
import { RESOURCE_KINDS } from "../../../src/types.ts";
import type { AgentSessionState, HandoverBase } from "../../../src/agent/agentState.ts";
import { documentLabel } from "../../../src/logic/numberedLabels.ts";
import type { ProjectChange } from "../../../src/authoring/projectContent.ts";
import {
  StaleProposalError,
  type ProjectProposal,
  type ProjectSnapshot,
} from "../../../src/authoring/projectModel.ts";
import { partBaseOf } from "../project/projectPartDraftRule.ts";
import { mergePart } from "../project/projectPartMerge.ts";
import { partSourceCompiles } from "../project/projectWorkingImage.ts";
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
/** The game that a change starts from, as the handover measures it. */
export function handoverBaseOf(
  base: ProjectSnapshot,
  profileId: ProfileId,
  allowMissingRooms: boolean,
): HandoverBase {
  const files = base.lastAdmissibleBuild!.files();
  return {
    rooms: projectPlan(base).rooms,
    logics: readableResources(openContainer(files, { profile: PROFILES[profileId] }), "logic"),
    allowMissingRooms,
  };
}

/** Everything a refused change names, for the model or the creator to act on. */
function refusalText(cause: unknown): string {
  let text = cause instanceof Error ? cause.message : String(cause);
  if (cause instanceof AgentCandidateError)
    for (const { key, message } of cause.diagnostics)
      text += ` ${key ? `${documentLabel(key)}: ` : ""}${message}`;
  return text;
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
  try {
    return candidate.finish("Authored room").changes();
  } catch (cause) {
    throw new Error(refusalText(cause), { cause });
  }
}

/**
 * What finished work changes in the game as it is now, beside what the creator changed since it was
 * started: `mergePart` for each part. `both` names the parts that both changed in one place, and
 * they hold the Agent's version. A finished room waits there, but in the plan the creator's entry
 * stays.
 */
function besideCreator(
  base: ProjectSnapshot,
  current: ProjectSnapshot,
  finished: readonly ProjectChange[],
  profileId: ProfileId,
  saved: true | "room" = true,
): { readonly changes: readonly ProjectChange[]; readonly both: readonly string[] } {
  const both: string[] = [];
  const made = new Map(finished.map(({ key, content }) => [key, content]));
  const merged = new Map(made);
  const read = (changes: typeof made, game: ProjectSnapshot) => (key: string) =>
    (changes.has(key) ? changes.get(key) : game.read(key)?.content) ?? undefined;
  const sides = { mine: read(made, base), merged: read(merged, current) };
  // Changes come in the order of their keys: a LOGIC after the merged names that it needs.
  for (const { key, content } of finished) {
    if (key === "tests") continue;
    const typed = base.read(key)?.content;
    const now = current.read(key)?.content;
    const plan = saved === "room" && key === "world";
    const { verdict, overlap, ...part } = mergePart({
      key,
      base: partBaseOf(typed),
      typed,
      theirs: plan ? content : now,
      mine: plan ? now : content,
      saved,
      compiles: (text, side) => partSourceCompiles(key, text, sides[side], profileId),
    });
    // A document that the creator deleted never comes back by itself.
    const gone = typed !== undefined && now === undefined && content !== null;
    if (verdict === "choose" || overlap || gone) both.push(key);
    if (both.length && saved === "room")
      throw new Error(
        `You and the room both changed ${documentLabel(key)}. Your version stays. Undo it and Retry, or discard.`,
      );
    merged.set(key, part.content);
  }
  return { changes: [...merged].map(([key, content]) => ({ key, content })), both };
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
 * use meanwhile: both took the lowest free ones. A flag or variable that the room knows only by its
 * own name moves to a free number, in that name and in the tests that the room adds. The room waits
 * where it has the number itself in a LOGIC, a Launch or a text, where both named the same resource,
 * and at the door, where the game has its LOGIC already.
 */
function apartFromCreator(
  was: ProjectSnapshot,
  now: ProjectSnapshot,
  state: AgentSessionState,
  changes: readonly ProjectChange[],
  atDoor: boolean,
  pending: readonly ProjectChange[],
  who: "room" | "Agent" = "room",
): readonly ProjectChange[] {
  const { container, profile, sources, authoring } = state;
  const room = { container, profile, dictionary: sources.words, bindings: authoring.bindings };
  const [base, current] = [numbersOf(was, profile), numbersOf(now, profile)];
  const draftBindings: Record<string, { readonly kind: string; readonly num: number }> = {};
  for (const { key, content } of pending) {
    if (key !== "bindings" || typeof content !== "string") continue;
    try {
      Object.assign(draftBindings, readBindingsDocument(content));
    } catch {
      /* Damaged bindings JSON keeps accepted bindings until repaired. */
    }
  }
  const allBindings = { ...current.bindings, ...draftBindings };
  const draft = { flag: new Set<number>(), variable: new Set<number>() };
  const indirect = { flag: false, variable: false };
  const words = pending.find(({ key }) => key === "words")?.content ?? now.read("words")?.content;
  const dictionary = projectLogicReader(words ? { words } : {}, room.profile).dictionary();
  for (const { key, content } of pending) {
    if (typeof content !== "string") continue;
    if (key.startsWith("logic:")) {
      try {
        compileProjectLogic(content, { profile: room.profile, dictionary, bindings: allBindings });
      } catch {
        // Nothing is provably free while a LOGIC is half typed, as in the ready-made forms.
        indirect.flag = indirect.variable = true;
        for (const num of numbersInText(content, allBindings)) {
          draft.flag.add(num);
          draft.variable.add(num);
        }
        continue;
      }
      const use = sourceStateUse(content, allBindings, room.profile);
      use.flags.forEach((id) => draft.flag.add(id));
      use.vars.forEach((id) => draft.variable.add(id));
      indirect.flag ||= use.indirectFlag;
      indirect.variable ||= use.indirectVar;
    } else if (key.startsWith("view:") || key === "inventory") {
      for (const match of content.matchAll(/%[vo]0*(\d{1,3})/g))
        draft.variable.add(Number(match[1]));
    }
  }
  // No LOGIC shows the numbers in tests and Launches, which stay as they are. A few too many is fine.
  const listed = ["tests", "world"]
    .flatMap((key) => [
      now.read(key)?.content,
      changes.find((it) => it.key === key)?.content,
      ...pending.filter((it) => it.key === key).map((it) => it.content),
    ])
    .flatMap((text) =>
      [...String(text).matchAll(/"(?:id"\s*:\s*)?(\d+)/g)].map((it) => Number(it[1])),
    );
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
    const mine = new Set([
      ...used(current),
      ...Object.values(draftBindings).flatMap((b) => (b.kind === kind ? b.num : [])),
      ...(state ? draft[kind] : []),
    ]);
    const theirs = used(room);
    // The interpreter owns the lowest flags and variables, for every room.
    const shared = [...theirs].filter((num) => mine.has(num) && !(state && num < 32));
    const before = shared.length ? occupiedIds(base, kind, undefined, () => {}) : theirs;
    for (const num of shared) {
      if (before.has(num)) continue;
      const own = Object.entries(names).filter(
        ([name, { kind: is, num: at }]) =>
          is === kind && at === num && !(name in base.bindings) && !(name in allBindings),
      );
      const free =
        state && !atDoor && own.length
          ? freeStateId({ ...current, bindings: names }, kind, {
              named: new Set([...theirs, ...listed, ...mine]),
              byNumber: indirect[kind],
            })
          : undefined;
      for (const [, binding] of own) binding.num = free ?? num;
      const text = `"${kind}s"\\s*:\\s*\\{[^}]*"${num}"${kind === "variable" ? `|%[vo]0*${num}(?!\\d)` : ""}`;
      const byNumber = ({ key, content }: ProjectChange) => {
        if (!key.startsWith("logic:")) return new RegExp(text).test(String(content));
        if (typeof content !== "string") return content !== null;
        const use = sourceStateUse(content, names, room.profile);
        return kind === "flag"
          ? use.indirectFlag || use.flags.has(num)
          : use.indirectVar || use.vars.has(num);
      };
      if (free === undefined || changes.some(byNumber))
        throw new Error(
          `You and the ${who} both use ${state ? `${kind} ${num}` : documentLabel(`${kind}:${num}`)}. ${who === "room" ? "Your version stays. Undo it and Retry, or discard." : "Change yours, or ask the Agent to use another."}`,
        );
      theirs.add(free);
      moved.set(`${kind}:${num}`, free);
    }
  }
  if (!moved.size) return changes;
  return changes.map((change) => {
    if (change === named) return { key: change.key, content: JSON.stringify(names) };
    if (change.key !== "tests" || typeof change.content !== "string") return change;
    const added = gameTestChanges(was.read("tests")?.content, change.content, room.profile)
      .filter((it) => it.kind === "added")
      .map(({ name }) => name);
    // A stored test names a flag or variable by its number: `flag`, `flags`, `var` or `vars`.
    const renumber = (field: string, value: unknown) => {
      const kind = /^(flag|var)s?$/.exec(field)?.[1]?.replace("var", "variable");
      for (const entry of [value].flat() as ({ id?: number } | null)[]) {
        const free = moved.get(`${kind}:${entry?.id}`);
        if (free !== undefined) entry!.id = free;
      }
      return value;
    };
    const all = JSON.parse(change.content) as { tests: { name: string }[] };
    for (const test of all.tests) if (added.includes(test.name)) JSON.stringify(test, renumber);
    return { key: change.key, content: JSON.stringify(all) };
  });
}

export interface AgentStep {
  readonly proposal: ProjectProposal;
  /** Parts that both changed in one place: the creator picks a version in the review. */
  readonly both: readonly string[];
  /** Why the step cannot go in, whichever version is picked. */
  readonly problem?: string | undefined;
}

/** The Agent's step on the game as the creator left it. */
export function agentStepOnto(
  { model, allowMissingRooms }: Pick<ProjectSession, "model" | "allowMissingRooms">,
  step: ProjectProposal,
  profileId: ProfileId,
): AgentStep {
  const { base, label } = step;
  const now = model.capture();
  if (sameNonTestDocuments(base.documents(), now.documents())) return { proposal: step, both: [] };
  const { changes, both } = besideCreator(base, now, step.changes(), profileId);
  const left = model.propose(now, label, changes);
  // Where both made the same change there is nothing left to check.
  if (!left.changes().length) return { proposal: left, both };
  let merged: readonly ProjectChange[] = changes.filter(({ key }) => key !== "tests");
  let problem: string | undefined;
  try {
    const own = { ...base, documents: step.documents };
    const { state } = workspaceOf(own, profileId, allowMissingRooms).openToolState();
    const apart = apartFromCreator(base, now, state, changes, false, [], "Agent");
    merged = mergeAgentTestChanges(base.documents(), now.documents(), apart, state.profile);
    // With a choice open it depends on the pick, which Apply builds.
    if (!both.length) workspaceOf(now, profileId, allowMissingRooms).propose(label, merged);
  } catch (cause) {
    problem = refusalText(cause);
  }
  return { proposal: model.propose(now, label, merged), both, problem };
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
    const pending = room ? (session.pendingDrafts?.() ?? []) : [];
    const offered =
      room && (moved || pending.length > 0)
        ? apartFromCreator(
            base,
            current,
            input.state,
            moved
              ? besideCreator(base, current, changes, input.profileId, "room").changes
              : changes,
            room.atDoor,
            pending,
          )
        : changes;
    const merged = mergeAgentTestChanges(base.documents(), current.documents(), offered, profile);
    if (!merged.length) return;
    // The game at the door goes on with the bytes it has, so the project must still have them too.
    if (
      room?.atDoor &&
      current.lastAdmissibleBuild!.identity.revision !== base.lastAdmissibleBuild!.identity.revision
    )
      throw new Error(
        "You changed the game while it waited for this room. Undo or Redo that change and Retry, or discard.",
      );
    if (moved || offered !== changes)
      workspaceOf(current, input.profileId, session.allowMissingRooms).propose(input.label, merged);
    const requireCreatorReview = () => {
      const latest = session.model.capture();
      const latestChanges = mergeAgentTestChanges(
        base.documents(),
        latest.documents(),
        offered,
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
            offered.find((change) => change.key === "tests")?.content,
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
