/** Resource identities inside recorded tests use the same native save and host codecs. */
import { decodeBase64, type GameTestSetup } from "../agent/gameTestSteps.ts";
import { decodeRecordedReplay } from "../agent/recordedReplay.ts";
import {
  decodeSave,
  encodeSave,
  decodeHostImage,
  encodeHostImage,
  type ReplayPair,
} from "../runtime/persistence.ts";
import type { ParkedContinuation } from "../runtime/replayState.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import type { ResourceKind } from "../types.ts";
import { fnv1a32 } from "../runtime/hash.ts";
import type { AssembleResult } from "../logic/assembler.ts";
import { compileProjectLogic } from "./projectLogic.ts";
import { readBindingsDocument } from "./projectDocuments.ts";
import { parseWordsTok } from "../logic/words.ts";
import type { ProjectContent } from "./projectContent.ts";
const REPLAY_KINDS: Record<ResourceKind, readonly number[]> = {
  logic: [0],
  view: [1, 5, 7],
  picture: [2, 4, 6, 8],
  sound: [3, 9],
};
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const value = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    text +=
      BASE64[(value >>> 18) & 63]! +
      BASE64[(value >>> 12) & 63]! +
      (i + 1 < bytes.length ? BASE64[(value >>> 6) & 63]! : "=") +
      (i + 2 < bytes.length ? BASE64[value & 63]! : "=");
  }
  return text;
}
/**
 * Where a LOGIC that waits after an action goes on, once the same statements have
 * other code: a move compiles a LOGIC of an earlier release anew. Undefined for a
 * wait inside a condition, which may ask in another order then.
 */
function movedOffset(
  before: AssembleResult,
  after: AssembleResult,
  pc: number,
  keyWait: boolean,
): number | undefined {
  const was = before.sourceMap!.entries;
  const now = after.sourceMap!.entries;
  if (was.length === now.length && was.every((entry, at) => entry.pc === now[at]!.pc)) return pc;
  if (keyWait) return undefined;
  const action = was.find(({ kind, endPc }) => kind === "action" && endPc === pc);
  return now.find(
    ({ kind, statementId }) => kind === "action" && statementId === action?.statementId,
  )?.endPc;
}
export function renumberTestSetup(input: {
  setup: GameTestSetup;
  kind: ResourceKind;
  from: number;
  to: number;
  profile: AgiProfile;
  /** The project before the move, whose bytes the recorded hashes name, and after it. */
  before: Readonly<Record<string, ProjectContent>>;
  documents: Readonly<Record<string, ProjectContent>>;
}): GameTestSetup {
  const replace = (number: number) => (number === input.from ? input.to : number);
  function pairs(pairs: ReplayPair[]): void {
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i]!;
      if (REPLAY_KINDS[input.kind].includes(pair.kind)) pair.value = replace(pair.value);
      // add.to.pic's following three pairs carry geometry and priority, rather than resource IDs.
      if (pair.kind === 5) i += 3;
    }
  }
  const host = decodeHostImage(decodeBase64(input.setup.image, "test setup"));
  const state = decodeSave(host.image, input.profile);
  if (input.kind === "logic") {
    state.vars[0] = replace(state.vars[0]!);
    state.vars[1] = replace(state.vars[1]!);
    for (const entry of state.logicResume) entry.logic = replace(entry.logic);
    if (input.from !== 255) {
      const size = (state.inventory[0] ?? 0) | ((state.inventory[1] ?? 0) << 8);
      for (
        let at = input.profile.inventoryHeaderBytes;
        at < input.profile.inventoryHeaderBytes + size;
        at += input.profile.inventoryEntryBytes
      )
        state.inventory[at + 2] = replace(state.inventory[at + 2]!);
    }
  }
  if (input.kind === "view") for (const object of state.objects) object.view = replace(object.view);
  if (input.kind === "picture") state.lastPicture = replace(state.lastPicture);
  pairs(state.replay);
  if (host.screen) pairs(host.screen);
  const words = input.documents["words"];
  const dictionary = new Map(
    words instanceof Uint8Array
      ? parseWordsTok(words).map((entry) => [entry.word, entry.id] as const)
      : typeof words === "string"
        ? (JSON.parse(words) as [string, number][])
        : [],
  );
  const compile = (
    documents: typeof input.documents,
    source: string,
    storedHash: number | undefined,
  ): AssembleResult => {
    const bound = documents["bindings"];
    const bindings = readBindingsDocument(typeof bound === "string" ? bound : "{}");
    return compileProjectLogic(source, {
      profile: input.profile,
      dictionary,
      bindings,
      sourceMap: true,
      storedHash,
    }).assembly;
  };
  function continuation(continuation: ParkedContinuation | null | undefined): void {
    if (!continuation) return;
    for (const frame of continuation.frames) {
      const was = input.before[`logic:${frame.logic}`];
      const moved = input.kind === "logic" && frame.logic === input.from;
      if (moved) frame.logic = input.to;
      const now = input.documents[`logic:${frame.logic}`];
      if (now === undefined) continue;
      if (typeof now !== "string") {
        frame.hash = fnv1a32(now);
        continue;
      }
      // The project compiles a LOGIC anew at its new number and keeps the bytes of the others.
      const after = compile(input.documents, now, moved ? undefined : frame.hash);
      if (typeof was === "string") {
        const before = compile(input.before, was, frame.hash);
        if (fnv1a32(before.payload) === frame.hash) {
          const waitsForKey = continuation.keyWait !== null && frame === continuation.frames.at(-1);
          const pc = movedOffset(before, after, frame.pc, waitsForKey);
          // The old hash makes the LOGIC start over, as after any other change to it.
          if (pc === undefined) continue;
          frame.pc = pc;
        }
      }
      frame.hash = fnv1a32(after.payload);
    }
    if (input.kind === "view")
      for (const modal of continuation.modals)
        if (modal.kind === "showObj") modal.view = replace(modal.view);
  }
  continuation(host.continuation);
  let replay = input.setup.replay;
  if (replay) {
    const recording = decodeRecordedReplay(replay);
    if (input.kind === "view") {
      recording.state.viewCache.loaded = recording.state.viewCache.loaded.map(replace);
      recording.state.viewCache.order = recording.state.viewCache.order.map(replace);
    }
    if (input.kind === "sound" && recording.state.sound)
      recording.state.sound.num = replace(recording.state.sound.num);
    continuation(recording.state.continuation);
    replay = JSON.stringify(recording);
  }
  const image = encodeSave(state, input.profile);
  const wrapped =
    host.screen === null
      ? image
      : encodeHostImage(image, host.screen, host.presentation, host.continuation, host.amigaRegion);
  return { image: base64(wrapped), ...(replay === undefined ? {} : { replay }) };
}

/** Definite resource identities carried by a recorded setup, independent of arbitrary variables. */
export function testSetupReferences(
  setup: GameTestSetup,
  profile: AgiProfile,
  options: { readonly activeOnly?: boolean } = {},
): readonly { kind: ResourceKind; num: number }[] {
  const references: { kind: ResourceKind; num: number }[] = [];
  const host = decodeHostImage(decodeBase64(setup.image, "test setup"));
  const state = decodeSave(host.image, profile);
  const add = (kind: ResourceKind, num: number) => references.push({ kind, num });
  add("logic", state.vars[0]!);
  if (!options.activeOnly) add("logic", state.vars[1]!);
  if (!options.activeOnly) for (const entry of state.logicResume) add("logic", entry.logic);
  for (const object of state.objects)
    if (!options.activeOnly || (object.state & 1) !== 0) add("view", object.view);
  if (!options.activeOnly) add("picture", state.lastPicture);
  const size = (state.inventory[0] ?? 0) | ((state.inventory[1] ?? 0) << 8);
  for (
    let at = profile.inventoryHeaderBytes;
    !options.activeOnly && at < profile.inventoryHeaderBytes + size;
    at += profile.inventoryEntryBytes
  ) {
    const room = state.inventory[at + 2]!;
    if (room > 0 && room < 255) add("logic", room);
  }
  function pairs(pairs: readonly ReplayPair[]): void {
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i]!;
      for (const kind of ["logic", "picture", "view", "sound"] as const)
        if (REPLAY_KINDS[kind].includes(pair.kind)) add(kind, pair.value);
      if (pair.kind === 5) i += 3;
    }
  }
  function continuation(continuation: ParkedContinuation | null | undefined): void {
    if (!continuation) return;
    for (const frame of continuation.frames) add("logic", frame.logic);
    for (const modal of continuation.modals) if (modal.kind === "showObj") add("view", modal.view);
  }
  pairs(state.replay.slice(0, state.replayActive));
  pairs(host.screen ?? []);
  continuation(host.continuation);
  if (setup.replay) {
    const replay = decodeRecordedReplay(setup.replay);
    replay.state.viewCache.loaded.forEach((num) => add("view", num));
    replay.state.viewCache.order.forEach((num) => add("view", num));
    if (replay.state.sound) add("sound", replay.state.sound.num);
    continuation(replay.state.continuation);
  }
  return references;
}
