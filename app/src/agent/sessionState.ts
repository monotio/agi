import { createAgentSessionState, type AgentSessionState } from "../../../src/agent/agentState.ts";
import { validateAuthoringState } from "../../../src/agent/authoringState.ts";
import { openContainer } from "../../../src/container/container.ts";
import { RESOURCE_KINDS, type ResourceKind } from "../../../src/types.ts";
import { validateRoomInventory } from "../../../src/agent/inventory.ts";

/** A candidate tool call owns its container and every mutable authoring map. */
export function forkAgentState(source: AgentSessionState): AgentSessionState {
  const next = createAgentSessionState(
    openContainer(source.getFiles(), { profile: source.profile }),
  );
  Object.assign(next, { profile: source.profile });
  Object.assign(next.sources, structuredClone(source.sources));
  next.authoring = validateAuthoringState(source.authoring);
  next.wordsPayload = source.wordsPayload ? new Uint8Array(source.wordsPayload) : undefined;
  next.objectPayload = source.objectPayload ? new Uint8Array(source.objectPayload) : undefined;
  next.testsPayload = source.testsPayload ? new Uint8Array(source.testsPayload) : undefined;
  next.genesisComplete = source.genesisComplete;
  next.readCommittedTests = source.readCommittedTests;
  next.finishTestsBase = source.finishTestsBase;
  next.handoverBase = source.handoverBase;
  next.finishTestsStatus = source.finishTestsStatus;
  next.finishTestsNotes = source.finishTestsNotes;
  // Session-scoped memory: forks share it, so a projected result stays retrievable
  // and a refused view correctable no matter which candidate ran.
  Object.assign(next, {
    diagnostics: source.diagnostics,
    testEvidence: source.testEvidence,
    refusedViews: source.refusedViews,
  });
  for (const [num, count] of source.pictureRounds) next.pictureRounds.set(num, count);
  return next;
}

function payload(
  state: AgentSessionState,
  kind: ResourceKind,
  num: number,
): Uint8Array | null | "corrupt" {
  try {
    return state.container.getResource(kind, num);
  } catch {
    return "corrupt";
  }
}

/** Compare actual compiled resources, independent of a tool's name or its claimed effects. */
export function changedResources(
  before: AgentSessionState,
  after: AgentSessionState,
): { kind: ResourceKind; num: number; payload: Uint8Array }[] {
  const changes: { kind: ResourceKind; num: number; payload: Uint8Array }[] = [];
  for (const kind of RESOURCE_KINDS)
    for (let num = 0; num < 256; num++) {
      const previous = payload(before, kind, num);
      const current = payload(after, kind, num);
      if (previous === current) continue;
      if (current === "corrupt" || !current)
        throw new Error(`Tool produced an invalid or removed ${kind} ${num}.`);
      if (
        previous === "corrupt" ||
        !previous ||
        previous.length !== current.length ||
        current.some((byte, index) => byte !== previous[index])
      )
        changes.push({ kind, num, payload: current });
    }
  return changes;
}

/**
 * A room turn may create the room and revise already-built resources — other
 * rooms' logic, shared views and sounds, the vocabulary — in the same staged
 * transaction. The triggers that keep it coherent: nothing may be removed or
 * corrupted (changedResources throws), existing word group ids stay bound, and
 * objects keep their names and starting rooms.
 */
export function validateRoomCandidate(
  original: AgentSessionState,
  before: AgentSessionState,
  candidate: AgentSessionState,
): void {
  changedResources(before, candidate);
  for (const [word, id] of original.sources.words)
    if (candidate.sources.words.get(word) !== id)
      throw new Error("Room preparation must preserve existing word group ids.");
  const objects = candidate.getFiles().get("OBJECT");
  if (objects) validateRoomInventory(original.getFiles().get("OBJECT"), objects, candidate.profile);
  else if (original.getFiles().has("OBJECT"))
    throw new Error("Room preparation cannot remove the inventory table.");
}
