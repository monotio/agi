import { isJoystickSample, type JoystickSample } from "../runtime/keys.ts";
/**
 * HistoryRecording — the versioned always-on session-history contract.
 *
 * While a game plays, the worker records every accepted boundary cause —
 * keys, direction holds and releases, typed input, prompt and host answers,
 * patches, pauses — stamped with the interpreter's logical tick and cycle,
 * plus checkpoint anchors complete enough to resume mid-play (save image,
 * parked continuation, PRNG state, clock accumulators, queued input) and
 * cheap sync marks that let a replay detect divergence.
 *
 * A recording replays deterministically offline: restore a segment's boot
 * (or any anchor), then apply the event stream at the recorded ticks — a
 * host answer resumes execution before the next tick, same-tick keys keep
 * queue order, and a patch applies at its recorded boundary, never to the
 * boot resources the earlier part of the tape ran on.
 *
 * Pure module: no browser, worker or Node APIs. The engine-facing helpers
 * take structural types so both the live worker and a scratch replayer can
 * feed them.
 */
import {
  MAX_PARSER_INPUT_LENGTH,
  validateEngineReplayState,
  type EngineReplayState,
} from "../runtime/replayState.ts";
import type { EngineMenuState } from "../runtime/engine.ts";
import { sha256Hex } from "../crypto.ts";
import { projectDocumentId } from "../authoring/projectContent.ts";
import {
  readProjectWorkspace,
  writeProjectWorkspace,
  type PortableProjectWorkspace,
} from "../authoring/projectWorkspace.ts";
import { PROFILES, type ProfileId } from "../runtime/profile.ts";
import { readRngPolicy, type RngPolicy } from "../runtime/rng.ts";
import { gameIdentity, type GameIdentity } from "../gameIdentity.ts";

/**
 * Version 3 adds the parked window's pixel frame (`saved.window`, admitted
 * by `allowWindow` below), the `menu` and `joystick` causes and `pcDisplay`
 * on boots and anchors — none of them expressible in a released version.
 * Boots may also carry `adoptDeclaredScriptSize` (1.2.5, an optional field
 * at the same version; absent replays as before).
 * `replayBehavior` (1.2.6) selects execution rules; omission keeps 1.2.5
 * behavior without changing released state or fingerprints. Resume here
 * starts a new segment with 1.2.6 rules and preserves the captured state.
 * No version bump is needed: the old meaning is represented by omission.
 * Version 2 added debugger boundaries and complete project admission
 * events; version-2 tapes may carry sync marks in either form — the
 * released combined `digest` or the split `state` + `text` digests — and
 * new writers emit the split digests (an optional-field extension at the
 * same version). Version 1 is the released contract.
 */
export const HISTORY_FORMAT_VERSION = 3;
/** Released recordings remain unchanged on read; the next append upgrades the header. */
export const HISTORY_FORMAT_READ_VERSIONS: readonly number[] = [1, 2, HISTORY_FORMAT_VERSION];

/** Worker in-memory ring bounds: records and bytes pending the host's ack. */
export const HISTORY_EVENT_LIMIT = 250_000;
export const HISTORY_BYTE_LIMIT = 48 * 1024 * 1024;
/** Posted-but-unacknowledged batch credit, same pattern as the trace stream. */
export const HISTORY_INFLIGHT_MAX = 4;
/**
 * Per-segment bounds during healthy recording: a live segment ends and rolls
 * over rather than grow past these, so the persisted tape's total is bounded
 * by HISTORY_SEGMENTS_MAX bounded segments.
 */
export const HISTORY_SEGMENT_BYTE_LIMIT = 8 * 1024 * 1024;
export const HISTORY_SEGMENT_EVENT_LIMIT = 25_000;

type HistoryPatchKind = "logic" | "picture" | "view" | "sound";

interface HistoryCommittedResource {
  kind: HistoryPatchKind;
  num: number;
  /** base64 resource payload. */
  data: string;
}

/** The container changes a room-authoring answer committed before resuming. */
export interface HistoryCommittedPatch {
  resources: HistoryCommittedResource[];
  /** base64 replacement WORDS.TOK / OBJECT / TESTS.JSON payloads. */
  words?: string;
  object?: string;
  tests?: string;
}

export type HistoryEndReason =
  | "boot"
  | "walkthrough"
  | "resume"
  | "quit"
  | "budget"
  | "eject"
  /** The debugger took over mid-session; the tape resumes in a later segment. */
  | "debugger";

/**
 * The end reasons each recording version may carry. Version 1 is the
 * released contract — a version-1 record never admits "debugger", so the
 * released reader could not have silently carried a reason it cannot name.
 * Versions 2 and 3 admit every released reason plus "debugger".
 */
const HISTORY_END_REASONS: Record<number, ReadonlySet<HistoryEndReason>> = {
  1: new Set(["boot", "walkthrough", "resume", "quit", "budget", "eject"]),
  2: new Set(["boot", "walkthrough", "resume", "quit", "budget", "eject", "debugger"]),
  3: new Set(["boot", "walkthrough", "resume", "quit", "budget", "eject", "debugger"]),
};

/** Browser input that may have to wait for an earlier submission to reach LOGIC. */
export type ParserInput =
  { kind: "key"; code: number } | { kind: "input"; text: string } | { kind: "edit"; text: string };

export type HistoryEventCause =
  /** Omission replays the released, immediate intake for this event. */
  | (ParserInput & { deferred?: true })
  | { kind: "direction"; dir: number }
  | { kind: "release" }
  /** Pointer click in 320x200 screen pixels; only click-to-walk profiles consume it. */
  | { kind: "click"; x: number; y: number }
  /** The Amiga menu strip: a button, pointer or tap event at a screen pixel (a sticky open is host access). */
  | {
      kind: "menu";
      op: "open" | "move" | "release" | "tap" | "cancel";
      x: number;
      y: number;
      sticky: boolean;
    }
  | { kind: "joystick"; sample: JoystickSample | null }
  | { kind: "dismiss" }
  | {
      kind: "answer";
      op: string;
      request: number;
      response: string;
      /** Successful numbered restore drains keys and lines waiting on the old game. */
      clearsInput?: true;
      /** op "room": which room was authored and what the patch committed. */
      room?: number;
      prepared?: boolean;
      patch?: HistoryCommittedPatch;
    }
  | {
      kind: "projectImage";
      files: Record<string, string>;
      documents: PortableProjectWorkspace;
      documentId: string;
      nativeChanged: boolean;
    }
  | { kind: "patch"; resource: HistoryPatchKind; num: number; data: string }
  | { kind: "patchMeta"; words?: string; object?: string; tests?: string }
  | { kind: "reenter"; room?: number }
  | { kind: "restart" }
  | { kind: "pause"; paused: boolean }
  | { kind: "sound"; enabled: boolean }
  | {
      /**
       * 60 Hz sound discharges that ran between host polls — the sound
       * timer or a mid-dispatch clock advance. They ride the event stream,
       * not the next poll's clock observation: a pause or input can be
       * recorded between the discharge and that poll, and only an ordered
       * event keeps replay from applying it after the boundary that
       * already observed its effect.
       */
      kind: "clock";
      ticks: number;
    }
  | { kind: "device"; device: number }
  | {
      kind: "debugWrite";
      vars: [number, number][];
      flags: [number, number][];
    }
  | {
      /**
       * The host-side authoring session's state at a committed change — the
       * sources, vocabulary, bindings and world plan the AgentSession works
       * from. The tape carries it so a Resume here adoption can reinstall
       * the state belonging to the adopted bytes rather than keeping a
       * future the player can no longer see. Replay treats it as metadata:
       * it is not an engine input.
       */
      kind: "authoring";
      snapshot: Record<string, unknown>;
    }
  | {
      /**
       * One BIOS-clock word the RNG consumed on a zero-state draw
       * (docs/fidelity.md, "Original RNG"): an external input, recorded
       * because zero is reachable mid-stream — recording only the boot's
       * seed could never reproduce a later clock read. Replay feeds the
       * stream's recorded words back in draw order; the event itself is
       * positional, applied through the reseed lane inside the pass.
       */
      kind: "reseed";
      value: number;
    }
  | { kind: "end"; reason: HistoryEndReason };

export interface HistoryEvent {
  /** Position in the segment's event stream. */
  seq: number;
  /** 60 Hz sound-clock tick within the segment; frozen while paused. */
  tick: number;
  /** Completed interpreter cycles within the segment. */
  cycle: number;
  cause: HistoryEventCause;
}

/** A journal room transition pinned to its position in the event stream. */
export interface HistoryRoomMark {
  seq: number;
  tick: number;
  cycle: number;
  room: number;
  via: string;
  edge?: string;
}

/**
 * A cheap checksum of interpreter state at a stream position plus diagnostic
 * fields. Marks detect divergence; they do not prove equivalence.
 *
 * Every mark carries the combined `digest` (FNV-1a over vars, flags, object
 * positions and the 25 text rows) so version-2 recordings stay readable by
 * released 1.2.4 readers. Current writers also emit the optional `state` and
 * `text` digests as a pair; older files express them by omission.
 */
export interface HistorySyncMark {
  seq: number;
  tick: number;
  cycle: number;
  /** FNV-1a over vars, flags, object positions and the 25 text rows. */
  digest: string;
  /** Current writer extension: FNV-1a over vars, flags and object positions. */
  state?: string;
  /** Current writer extension: FNV-1a over the 25 text rows. */
  text?: string;
  /** Omission selects the earlier whole-cell erasure rules for the text digest. */
  pixelText?: true;
  room: number;
  score: number;
  patchGeneration: number;
  modal: string | null;
}

/** Cycle-clock accumulators at a boundary (the host's time base is restored). */
interface HistoryClock {
  remainder: number;
  increments: number;
  paused: boolean;
}

/**
 * A run of identical per-poll clock observations, run-length encoded on the
 * segment's tick axis: `n` consecutive host polls beginning at `tick` each
 * discharged `sound` 60 Hz sound ticks and did (`cycle`) or did not fire a
 * logic cycle. Wall-clock scheduling is a recorded input — replay feeds the
 * observation back instead of re-deriving discharge counts from a virtual
 * clock, so timer jitter and suspended-tab gaps replay identically.
 */
export interface HistoryClockRun {
  tick: number;
  n: number;
  /** 60 Hz sound ticks each covered poll discharged — any count. */
  sound: number;
  /** Whether each covered poll's cycle poll fired a logic cycle. */
  cycle: boolean;
}

/**
 * A complete mid-play restore point: the recording image (save bytes, screen
 * and parked continuation) plus everything outside it — transient replay
 * state, the worker's input queues and request serial, the RNG word and
 * clocks. History deliberately restores the RNG position the authentic
 * save excludes (docs/fidelity.md, save/restart audit).
 */
export interface HistoryAnchor {
  /** Position in the segment's event stream (events applied before it). */
  seq: number;
  tick: number;
  cycle: number;
  reason: "boot" | "room" | "autosave" | "flush" | "pause" | "resume";
  /** base64 recordingImage() bytes. */
  image: string;
  replay: EngineReplayState;
  inputQueue: number[];
  directionQueue: number[];
  /** Submitted command lines not yet consumed by takeInputLine. */
  inputLines: string[];
  deferredInput?: ParserInput[];
  /** Pointer clicks not yet consumed by takePointerClicks; absent on older tapes. */
  clickQueue?: [number, number][];
  joystick?: JoystickSample | null;
  /** Host-request serial, so replayed requests keep their answer pairing. */
  requestSerial: number;
  rng: number;
  rngPolicy?: RngPolicy;
  clock: HistoryClock;
  /** Sound-clock fractional carry (ms·60 units) at this boundary. */
  soundRemainder?: number;
  soundDevice: number;
  /** resourceSetHint of the container at this anchor — a cache hint, not identity. */
  resourceSet: string;
  patchGeneration: number;
  /** Recorded semantic fingerprint — replay must re-derive it after restore. */
  fingerprint: HistoryFingerprint;
}

/**
 * A segment's starting state — self-contained: the full file set and
 * dictionary at segment start, plus the resume point when the segment
 * continues mid-play (autosave resume, replay takeover, budget rollover).
 */
export interface HistoryProjectDocuments {
  readonly documents: PortableProjectWorkspace;
  readonly documentId: string;
}

export interface HistoryBoot {
  /** The admitted source/native documents when a segment continues an edited run. */
  project?: HistoryProjectDocuments;
  /** base64 per file name — the exact resources the segment replays onto. */
  files: Record<string, string>;
  /** liveDictionary entries at segment start. */
  dictionary: [string, number][];
  /** The recorded session allowed the prepareRoom host hook (authored games). */
  authorRooms: boolean;
  /** Interpreter-profile override the session booted under; absent detects from `files`. */
  profile?: ProfileId;
  /** Absent uses the released NTSC timing. */
  amigaRegion?: "ntsc" | "pal";
  /** The PC display the segment ran on (src/runtime/display.ts); absent is EGA. */
  pcDisplay?: "cga-rgb";
  /** Execution rules of this recorded segment; omission means the released 1.2.5 rules. */
  replayBehavior?: "1.2.5" | "1.2.6";
  /**
   * The segment's engine ran with the authored-project host option
   * `adoptDeclaredScriptSize` (docs/fidelity.md, "Authored script buffer on
   * live edits"); absent ran without it.
   */
  adoptDeclaredScriptSize?: true;
  legacyRoomMemory?: true;
  /** Set when the segment continues an earlier one (replay takeover, budget rollover). */
  resumedFrom?: { segment: string; seq: number; tick: number };
  image?: string;
  replay?: EngineReplayState;
  menus?: EngineMenuState;
  inputQueue?: number[];
  directionQueue?: number[];
  inputLines?: string[];
  deferredInput?: ParserInput[];
  clickQueue?: [number, number][];
  joystick?: JoystickSample | null;
  /** The RNG's 16-bit state word at this point (docs/fidelity.md, "Original RNG"). */
  rng: number;
  rngPolicy?: RngPolicy;
  clock?: HistoryClock;
  /** Sound-clock fractional carry (ms·60 units) at this resume point. */
  soundRemainder?: number;
  soundDevice: number;
  /** resourceSetHint of `files` — a cache hint, not identity. */
  resourceSet: string;
  requestSerial: number;
  /** Recorded semantic fingerprint — replay must re-derive it after restore. */
  fingerprint: HistoryFingerprint;
}

/**
 * One continuous run of play: boot state, anchors, the event stream and its
 * marks. A segment ends explicitly — a walkthrough takeover, a new boot, a
 * quit, a budget rollover — or stays open as the live tail.
 */
export interface HistorySegment {
  id: string;
  /** Format version the segment was opened under when the enclosing recording header was later upgraded. */
  version?: number;
  boot: HistoryBoot;
  anchors: HistoryAnchor[];
  events: HistoryEvent[];
  marks: HistoryRoomMark[];
  sync: HistorySyncMark[];
  /** Per-poll clock observations, RLE on the tick axis; absent on pre-lane tapes. */
  clock?: HistoryClockRun[];
  /** seq of the next unrecorded event at end; a gap before it marks a dropped tail. */
  end?: { seq: number; tick: number; cycle: number; reason: HistoryEndReason };
}

export interface HistoryRecording {
  version: number;
  /** The library entry and playable-bytes revision this tape belongs to. */
  identity: GameIdentity;
  /** Interpreter profile id the first segment booted under. */
  profile: ProfileId;
  /** resourceSetHint at the first segment's start — a cache hint, not identity. */
  resourceSet: string;
  startedAt: number;
  segments: HistorySegment[];
  /** Segments the retention bound evicted; segment[0] is the earliest kept. */
  dropped?: number;
}

/** One transport unit: stream data up to and including its closing anchor. */
export interface HistoryBatch {
  segment: string;
  batch: number;
  /** Event range covered: [seqStart, seqEnd). */
  seqStart: number;
  seqEnd: number;
  boot?: HistoryBoot;
  events: HistoryEvent[];
  marks: HistoryRoomMark[];
  sync: HistorySyncMark[];
  /** The clock observations recorded while this batch accumulated. */
  clock?: HistoryClockRun[];
  anchor?: HistoryAnchor;
  end?: { seq: number; tick: number; cycle: number; reason: HistoryEndReason };
  /**
   * Batch numbers this batch's sender deliberately abandoned — the queue
   * overflow's dropped tail. Storage may skip exactly these in the commit
   * ledger; an `end` marker alone never grants a jump, so a normal closer
   * still waits for its missing predecessors.
   */
  gap?: number[];
}

// ---------- sync marks ----------

const V_ROOM = 0;
const V_SCORE = 3;

/** The engine surface the sync digest reads — the worker's Engine satisfies it. */
export interface HistorySyncSource {
  vars: ArrayLike<number>;
  flags: ArrayLike<number>;
  readObjects(): readonly { num: number; x: number; y: number }[];
  textRow(row: number, releasedErasure?: boolean): string;
  patchGeneration: number;
  modalKind: string | null;
}

function digestOf(feedAll: (feed: (v: number) => void) => void): string {
  let hash = 0x811c9dc5;
  feedAll((v: number): void => {
    hash = Math.imul(hash ^ (v & 0xffff), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ (v >>> 16), 0x01000193) >>> 0;
  });
  return hash.toString(16).padStart(8, "0");
}

function feedState(engine: HistorySyncSource, feed: (v: number) => void): void {
  for (let i = 0; i < engine.vars.length; i++) feed(engine.vars[i]!);
  for (let i = 0; i < engine.flags.length; i++) feed(engine.flags[i]!);
  for (const o of engine.readObjects()) {
    feed(o.num);
    feed(o.x);
    feed(o.y);
  }
}

function feedText(
  engine: HistorySyncSource,
  feed: (v: number) => void,
  releasedErasure = false,
): void {
  for (let row = 0; row < 25; row++) {
    const text = engine.textRow(row, releasedErasure);
    for (let i = 0; i < text.length; i++) feed(text.charCodeAt(i));
    feed(0x10000);
  }
}

/**
 * The released combined digest: FNV-1a over vars, flags, object positions
 * and the 25 text rows. Version-2 tapes written before the split digests
 * carry only this value; it is kept to read those tapes, never for replay
 * gating.
 */
export function historySyncDigest(engine: HistorySyncSource): string {
  return digestOf((feed) => {
    feedState(engine, feed);
    feedText(engine, feed);
  });
}

export function computeSyncMark(
  engine: HistorySyncSource,
  seq: number,
  tick: number,
  cycle: number,
  pixelText = true,
): HistorySyncMark & { state: string; text: string } {
  return {
    seq,
    tick,
    cycle,
    digest: historySyncDigest(engine),
    state: digestOf((feed) => feedState(engine, feed)),
    text: digestOf((feed) => feedText(engine, feed, !pixelText)),
    ...(pixelText ? { pixelText: true as const } : {}),
    room: engine.vars[V_ROOM] ?? 0,
    score: engine.vars[V_SCORE] ?? 0,
    patchGeneration: engine.patchGeneration,
    modal: engine.modalKind,
  };
}

// ---------- semantic fingerprints ----------

/** The fingerprint format riding anchors and segment boots. */
export const HISTORY_FINGERPRINT_VERSION = 1;

/**
 * A recorded hash over the semantic state at a resume point. Replay
 * re-captures the same fields from the restored scratch session and the
 * two must agree — the recorded expectation is compared against the
 * restore, never a hash recomputed over state that was never checked.
 */
export interface HistoryFingerprint {
  v: number;
  /** 16 hex chars: FNV-1a-64 over the canonical semantic record. */
  hash: string;
}

/**
 * The fields a fingerprint covers — everything that decides future
 * behavior at a resume point: the save image (vars, flags, strings, item
 * locations, the object table's motion/cycle records, screen and the
 * parked continuation), the host replay state (parser, controllers, menu
 * state, sound playback, the engine's own input queue and continuation),
 * the worker's queued input and request serial, the PRNG word, both
 * scheduler accumulators, the sound device and the container identity.
 *
 * Excluded host-only fields, and why:
 * - `files`: `resourceSet` is their identity — hashing megabytes of
 *   container bytes per resume point buys nothing the revision does not.
 * - `seq`/`tick`/`cycle`/`reason`/`resumedFrom`: position and provenance —
 *   where the record sits, not what it means.
 * - Wall-clock bases (`previous` on both clocks): re-based onto the host
 *   clock at restore by contract; only the accumulators are state.
 * - Engine fields `restoreReplayState` deliberately re-arms
 *   (pendingAnswer, saveDialogMode, modal serials): they describe an
 *   in-flight interaction, not resumable state.
 */
export interface HistorySemanticState {
  amigaRegion?: "ntsc" | "pal";
  pcDisplay?: "cga-rgb";
  replayBehavior?: "1.2.5" | "1.2.6";
  adoptDeclaredScriptSize?: true;
  legacyRoomMemory?: true;
  documentId?: string;
  authorRooms?: boolean;
  dictionary?: [string, number][];
  image?: string;
  replay?: unknown;
  menus?: unknown;
  inputQueue?: number[];
  directionQueue?: number[];
  inputLines?: string[];
  deferredInput?: ParserInput[];
  clickQueue?: [number, number][];
  joystick?: JoystickSample | null;
  requestSerial: number;
  rng: number;
  rngPolicy?: RngPolicy;
  clock?: HistoryClock;
  soundRemainder?: number;
  soundDevice: number;
  resourceSet: string;
  patchGeneration?: number;
}

const sortDictionary = (entries: readonly [string, number][]): [string, number][] =>
  [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** The semantic view of a recorded anchor — every resumable-state field it carries. */
export function historyAnchorSemantic(
  anchor: Omit<HistoryAnchor, "fingerprint">,
): HistorySemanticState {
  const out: HistorySemanticState = {
    image: anchor.image,
    replay: anchor.replay,
    inputQueue: anchor.inputQueue,
    directionQueue: anchor.directionQueue,
    inputLines: anchor.inputLines,
    requestSerial: anchor.requestSerial,
    rng: anchor.rng,
    clock: anchor.clock,
    soundDevice: anchor.soundDevice,
    resourceSet: anchor.resourceSet,
    patchGeneration: anchor.patchGeneration,
  };
  if (anchor.rngPolicy !== undefined) out.rngPolicy = anchor.rngPolicy;
  if (anchor.deferredInput !== undefined) out.deferredInput = anchor.deferredInput;
  if (anchor.clickQueue !== undefined) out.clickQueue = anchor.clickQueue;
  if (anchor.joystick !== undefined) out.joystick = anchor.joystick;
  if (anchor.soundRemainder !== undefined) out.soundRemainder = anchor.soundRemainder;
  return out;
}

/** The semantic view of a segment boot — every resumable-state field it carries. */
export function historyBootSemantic(
  boot: Omit<HistoryBoot, "fingerprint"> & { fingerprint?: HistoryFingerprint },
): HistorySemanticState {
  const out: HistorySemanticState = {
    authorRooms: boot.authorRooms,
    dictionary: sortDictionary(boot.dictionary),
    requestSerial: boot.requestSerial,
    rng: boot.rng,
    soundDevice: boot.soundDevice,
    resourceSet: boot.resourceSet,
  };
  if (boot.rngPolicy !== undefined) out.rngPolicy = boot.rngPolicy;
  if (boot.amigaRegion === "pal") out.amigaRegion = "pal";
  if (boot.pcDisplay === "cga-rgb") out.pcDisplay = "cga-rgb";
  if (boot.replayBehavior !== undefined) out.replayBehavior = boot.replayBehavior;
  if (boot.adoptDeclaredScriptSize === true) out.adoptDeclaredScriptSize = true;
  if (boot.legacyRoomMemory === true) out.legacyRoomMemory = true;
  if (boot.project !== undefined) out.documentId = boot.project.documentId;
  if (boot.image !== undefined) out.image = boot.image;
  if (boot.replay !== undefined) out.replay = boot.replay;
  if (boot.menus !== undefined) out.menus = boot.menus;
  if (boot.inputQueue !== undefined) out.inputQueue = boot.inputQueue;
  if (boot.directionQueue !== undefined) out.directionQueue = boot.directionQueue;
  if (boot.inputLines !== undefined) out.inputLines = boot.inputLines;
  if (boot.deferredInput !== undefined) out.deferredInput = boot.deferredInput;
  if (boot.clickQueue !== undefined) out.clickQueue = boot.clickQueue;
  if (boot.joystick !== undefined) out.joystick = boot.joystick;
  if (boot.clock !== undefined) out.clock = boot.clock;
  if (boot.soundRemainder !== undefined) out.soundRemainder = boot.soundRemainder;
  // Early PAL writers bound timing in replay state before adding the boot
  // region to this hash. Both region fields must agree, and every other
  // recorded field must still match the original fingerprint.
  if (
    boot.amigaRegion === "pal" &&
    boot.replay?.amigaRegion === "pal" &&
    boot.fingerprint?.v === 1
  ) {
    const earlier = { ...out };
    delete earlier.amigaRegion;
    if (historyFingerprint(earlier).hash === boot.fingerprint.hash) return earlier;
  }
  return out;
}

/** Deterministic serialization: sorted object keys, arrays in order, undefined dropped. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalize(child)}`);
  }
  return `{${parts.join(",")}}`;
}

export function historyFingerprint(state: HistorySemanticState): HistoryFingerprint {
  const text = canonicalize(state);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return { v: HISTORY_FINGERPRINT_VERSION, hash: hash.toString(16).padStart(16, "0") };
}

/** A recorded anchor, stamped with the fingerprint replay must re-derive. */
export function stampAnchor(anchor: Omit<HistoryAnchor, "fingerprint">): HistoryAnchor {
  return { ...anchor, fingerprint: historyFingerprint(historyAnchorSemantic(anchor)) };
}

/** A segment boot, stamped with the fingerprint replay must re-derive. */
export function stampBoot(boot: Omit<HistoryBoot, "fingerprint">): HistoryBoot {
  return { ...boot, fingerprint: historyFingerprint(historyBootSemantic(boot)) };
}

// ---------- validation (project archives are untrusted input) ----------

const MAX_HISTORY_EVENTS = 2_000_000;
const MAX_HISTORY_TEXT = 64 * 1024;
const MAX_HISTORY_B64 = 64 * 1024 * 1024;
const MAX_HISTORY_STRING = 256 * 1024;

function fail(message: string): never {
  throw new Error(`Invalid history recording: ${message}`);
}

/**
 * The committed stream is a contiguous prefix — a batch lands only as its
 * segment's next sequence, so every lane reads in stream order: events
 * strictly (each owns its seq), marks, sync marks and anchors not
 * decreasing (a boundary stamps the position without consuming it). A tape
 * whose lanes are out of order was written badly; replay would apply it
 * wrongly, so validation refuses it at the boundary.
 */
function checkSeqOrder(list: readonly { seq: number }[], name: string, strict: boolean): void {
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1]!.seq;
    const cur = list[i]!.seq;
    if (strict ? cur <= prev : cur < prev) fail(`segment ${name} must be ordered by seq.`);
  }
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function int(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max)
    fail(`${name} must be an integer in range.`);
  return value;
}

function num(value: unknown, name: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    fail(`${name} must be a number in range.`);
  return value;
}

function text(value: unknown, name: string, max = MAX_HISTORY_TEXT): string {
  if (typeof value !== "string" || value.length > max) fail(`${name} must be bounded text.`);
  return value;
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
function b64(value: unknown, name: string, max = MAX_HISTORY_B64): string {
  if (typeof value !== "string" || value.length > max || !B64.test(value))
    fail(`${name} must be bounded base64.`);
  return value;
}

function numberList(value: unknown, name: string, max = 4096): number[] {
  if (!Array.isArray(value) || value.length > max) fail(`${name} must be a bounded list.`);
  return value.map((v) => int(v, name));
}

function stringList(value: unknown, name: string, max = 1024): string[] {
  if (!Array.isArray(value) || value.length > max) fail(`${name} must be a bounded list.`);
  return value.map((v) => text(v, name, MAX_PARSER_INPUT_LENGTH));
}

function parserInput(value: unknown): ParserInput {
  if (!isObj(value)) fail("parser input must be an object.");
  const kind = value["kind"];
  if (kind === "key") return { kind, code: int(value["code"], "key code", 0xffff) };
  if (kind === "edit" || kind === "input")
    return { kind, text: text(value["text"], kind, MAX_PARSER_INPUT_LENGTH) };
  return fail("parser input kind is invalid.");
}

function deferredInput(value: unknown): ParserInput[] {
  if (!Array.isArray(value) || value.length > 4096) fail("deferred input must be a bounded list.");
  return value.map(parserInput);
}

function clickPairs(value: unknown, name: string): [number, number][] {
  if (!Array.isArray(value) || value.length > 256) fail(`${name} must be a bounded list.`);
  return value.map((p): [number, number] => {
    if (!Array.isArray(p) || p.length !== 2) fail(`${name} entries must be [x, y] pairs.`);
    return [int(p[0], `${name} x`, 319), int(p[1], `${name} y`, 199)];
  });
}

// dictionary is the stored agent history record field.
function dictionary(value: unknown): [string, number][] {
  if (!Array.isArray(value) || value.length > 65536) fail("dictionary must be a bounded list.");
  return value.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2)
      fail("dictionary entries must be [word, id] pairs.");
    return [text(entry[0], "dictionary word", 64), int(entry[1], "dictionary id", 0xffff)];
  });
}

function clock(value: unknown): HistoryClock {
  if (!isObj(value)) fail("clock must be an object.");
  return {
    remainder: num(value["remainder"], "clock.remainder", 1000),
    increments: int(value["increments"], "clock.increments"),
    paused: value["paused"] === true,
  };
}

/**
 * The clock-observation lane: runs must be ordered by start tick and
 * non-overlapping; coverage gaps are tolerated (a torn batch's tail) and
 * replay falls back to virtual derivation for uncovered polls.
 */
function clockRuns(value: unknown): HistoryClockRun[] {
  if (!Array.isArray(value) || value.length > MAX_HISTORY_EVENTS)
    fail("clock runs must be a bounded list.");
  let covered = 0;
  return value.map((r) => {
    if (!isObj(r)) fail("clock run must be an object.");
    const run: HistoryClockRun = {
      tick: int(r["tick"], "clock run tick"),
      n: int(r["n"], "clock run n"),
      sound: int(r["sound"], "clock run sound"),
      cycle: r["cycle"] === true,
    };
    if (run.n === 0 || run.tick < covered) fail("clock runs must be ordered and non-overlapping.");
    covered = run.tick + run.n;
    return run;
  });
}

/** Mirrors the engine's restoreMenuState contract so archives validate ahead of restore. */
function menus(value: unknown): EngineMenuState {
  const fail_ = () => fail("menus must be a valid engine menu state.");
  if (!isObj(value)) return fail_();
  const headings = value["headings"];
  if (
    !Array.isArray(headings) ||
    headings.length > 40 ||
    typeof value["finalized"] !== "boolean" ||
    typeof value["requested"] !== "boolean" ||
    !Number.isInteger(value["heading"]) ||
    (value["heading"] as number) < 0 ||
    (value["heading"] as number) >= Math.max(1, headings.length)
  )
    return fail_();
  return {
    headings: headings.map((heading) => {
      if (!isObj(heading)) return fail_();
      const items = heading["items"];
      if (
        typeof heading["title"] !== "string" ||
        heading["title"].length > 1000 ||
        typeof heading["enabled"] !== "boolean" ||
        !Array.isArray(items) ||
        items.length > 255 ||
        !Number.isInteger(heading["current"]) ||
        (heading["current"] as number) < 0 ||
        (heading["current"] as number) >= Math.max(1, items.length)
      )
        return fail_();
      return {
        title: heading["title"],
        enabled: heading["enabled"],
        current: heading["current"] as number,
        items: items.map((item) => {
          if (
            !isObj(item) ||
            typeof item["text"] !== "string" ||
            item["text"].length > 1000 ||
            typeof item["enabled"] !== "boolean" ||
            !Number.isInteger(item["id"]) ||
            (item["id"] as number) < 0 ||
            (item["id"] as number) > 255
          )
            return fail_();
          return { text: item["text"], id: item["id"] as number, enabled: item["enabled"] };
        }),
      };
    }),
    finalized: value["finalized"],
    heading: value["heading"] as number,
    requested: value["requested"],
  };
}

function committedPatch(value: unknown): HistoryCommittedPatch {
  if (!isObj(value)) fail("patch must be an object.");
  const resources = value["resources"];
  if (!Array.isArray(resources) || resources.length > 256)
    fail("patch.resources must be a bounded list.");
  const out: HistoryCommittedPatch = {
    resources: resources.map((r) => {
      if (!isObj(r) || !["logic", "picture", "view", "sound"].includes(String(r["kind"])))
        fail("patch resource kind is invalid.");
      return {
        kind: r["kind"] as HistoryPatchKind,
        num: int(r["num"], "patch num", 255),
        data: b64(r["data"], "patch data"),
      };
    }),
  };
  if (value["words"] !== undefined) out.words = b64(value["words"], "patch words");
  if (value["object"] !== undefined) out.object = b64(value["object"], "patch object");
  if (value["tests"] !== undefined) out.tests = b64(value["tests"], "patch tests");
  return out;
}

function eventCause(
  value: unknown,
  endReasons: ReadonlySet<HistoryEndReason>,
  version: number,
): HistoryEventCause {
  if (!isObj(value)) fail("event cause must be an object.");
  switch (value["kind"]) {
    case "key":
    case "edit":
    case "input":
      if (value["deferred"] !== undefined && value["deferred"] !== true)
        fail("deferred input marker is invalid.");
      return { ...parserInput(value), ...(value["deferred"] === true ? { deferred: true } : {}) };
    case "direction":
      return { kind: "direction", dir: int(value["dir"], "direction", 0xff) };
    case "release":
      return { kind: "release" };
    case "joystick": {
      const sample = value["sample"];
      if (sample !== null && !isJoystickSample(sample)) fail("joystick sample is invalid.");
      return { kind: "joystick", sample: sample === null ? null : { ...sample } };
    }
    case "click":
      return {
        kind: "click",
        x: int(value["x"], "click x", 319),
        y: int(value["y"], "click y", 199),
      };
    case "menu": {
      const op = value["op"];
      if (op !== "open" && op !== "move" && op !== "release" && op !== "tap" && op !== "cancel")
        fail("menu op is invalid.");
      // A sticky open starts off screen (-1, -1): no title is under a button.
      const coordinate = (v: unknown, name: string, max: number) =>
        v === -1 ? -1 : int(v, name, max);
      return {
        kind: "menu",
        op,
        x: coordinate(value["x"], "menu x", 319),
        y: coordinate(value["y"], "menu y", 199),
        sticky: value["sticky"] === true,
      };
    }
    case "dismiss":
      return { kind: "dismiss" };
    case "answer": {
      const out: HistoryEventCause & { kind: "answer" } = {
        kind: "answer",
        op: text(value["op"], "answer op", 64),
        request: int(value["request"], "answer request"),
        response: text(value["response"], "answer response", MAX_HISTORY_B64),
      };
      if (out.op === "restore" && value["clearsInput"] === true) out.clearsInput = true;
      if (value["room"] !== undefined) out.room = int(value["room"], "answer room", 255);
      if (value["prepared"] !== undefined) out.prepared = value["prepared"] === true;
      if (value["patch"] !== undefined) out.patch = committedPatch(value["patch"]);
      return out;
    }
    case "projectImage": {
      if (version < 2) fail("project images require recording version 2.");
      const files = value["files"];
      if (!isObj(files) || Object.keys(files).length > 1024)
        fail("project files must be a bounded map.");
      const documentId = value["documentId"];
      if (typeof documentId !== "string" || !/^[a-f0-9]{64}$/.test(documentId))
        fail("project document identity is invalid.");
      if (typeof value["nativeChanged"] !== "boolean")
        fail("project image native change is invalid.");
      const documents = readProjectWorkspace(value["documents"]);
      if (projectDocumentId(documents, sha256Hex) !== documentId)
        fail("project document identity differs from its documents.");
      return {
        kind: "projectImage",
        documentId,
        nativeChanged: value["nativeChanged"],
        documents: writeProjectWorkspace(documents),
        files: Object.fromEntries(
          Object.entries(files).map(([name, data]) => {
            if (!/^[A-Z0-9._-]+$/i.test(name)) fail("project file name is invalid.");
            return [name, b64(data, `project file ${name}`)];
          }),
        ),
      };
    }
    case "patch":
      if (!["logic", "picture", "view", "sound"].includes(String(value["resource"])))
        fail("patch resource kind is invalid.");
      return {
        kind: "patch",
        resource: value["resource"] as HistoryPatchKind,
        num: int(value["num"], "patch num", 255),
        data: b64(value["data"], "patch data"),
      };
    case "patchMeta": {
      const out: HistoryEventCause & { kind: "patchMeta" } = { kind: "patchMeta" };
      if (value["words"] !== undefined) out.words = b64(value["words"], "words");
      if (value["object"] !== undefined) out.object = b64(value["object"], "object");
      if (value["tests"] !== undefined) out.tests = b64(value["tests"], "tests");
      return out;
    }
    case "reenter": {
      const out: HistoryEventCause & { kind: "reenter" } = { kind: "reenter" };
      if (value["room"] !== undefined) out.room = int(value["room"], "reenter room", 255);
      return out;
    }
    case "restart":
      return { kind: "restart" };
    case "pause":
      return { kind: "pause", paused: value["paused"] === true };
    case "sound":
      return { kind: "sound", enabled: value["enabled"] === true };
    case "clock":
      return { kind: "clock", ticks: int(value["ticks"], "clock ticks", 1_000_000) };
    case "device":
      return { kind: "device", device: int(value["device"], "device", 0xff) };
    case "debugWrite": {
      const pairs = (v: unknown, name: string): [number, number][] => {
        if (!Array.isArray(v) || v.length > 256) fail(`${name} must be a bounded list.`);
        return v.map((p) => {
          if (!Array.isArray(p) || p.length !== 2) fail(`${name} entries must be pairs.`);
          return [int(p[0], name, 0xff), int(p[1], name, 0xff)];
        });
      };
      return {
        kind: "debugWrite",
        vars: pairs(value["vars"] ?? [], "debugWrite.vars"),
        flags: pairs(value["flags"] ?? [], "debugWrite.flags"),
      };
    }
    case "authoring": {
      const snapshot = value["snapshot"];
      if (!isObj(snapshot) || JSON.stringify(snapshot).length > 4 * 1024 * 1024)
        fail("authoring snapshot is invalid.");
      return { kind: "authoring", snapshot };
    }
    case "reseed":
      return { kind: "reseed", value: int(value["value"], "reseed value", 0xffff) };
    case "end": {
      const reason = text(value["reason"], "end reason", 64);
      if (!endReasons.has(reason as HistoryEndReason)) fail("end reason is invalid.");
      return { kind: "end", reason: reason as HistoryEndReason };
    }
    default:
      fail(`unknown event cause ${String(value["kind"])}.`);
  }
}

function events(
  value: unknown,
  endReasons: ReadonlySet<HistoryEndReason>,
  version: number,
): HistoryEvent[] {
  if (!Array.isArray(value) || value.length > MAX_HISTORY_EVENTS)
    fail("events must be a bounded list.");
  return value.map((e) => {
    if (!isObj(e)) fail("event must be an object.");
    return {
      seq: int(e["seq"], "event seq"),
      tick: int(e["tick"], "event tick"),
      cycle: int(e["cycle"], "event cycle"),
      cause: eventCause(e["cause"], endReasons, version),
    };
  });
}

function roomMarks(value: unknown): HistoryRoomMark[] {
  if (!Array.isArray(value) || value.length > 1_000_000) fail("marks must be a bounded list.");
  return value.map((m) => {
    if (!isObj(m)) fail("mark must be an object.");
    const out: HistoryRoomMark = {
      seq: int(m["seq"], "mark seq"),
      tick: int(m["tick"], "mark tick"),
      cycle: int(m["cycle"], "mark cycle"),
      room: int(m["room"], "mark room", 255),
      via: text(m["via"], "mark via", 64),
    };
    if (m["edge"] !== undefined) out.edge = text(m["edge"], "mark edge", 16);
    return out;
  });
}

function syncMarks(value: unknown): HistorySyncMark[] {
  if (!Array.isArray(value) || value.length > 1_000_000) fail("sync marks must be a bounded list.");
  return value.map((m) => {
    if (!isObj(m)) fail("sync mark must be an object.");
    const hasState = m["state"] !== undefined;
    const hasText = m["text"] !== undefined;
    if (hasState !== hasText) fail("sync mark must carry both state and text digests or neither.");
    if (m["pixelText"] !== undefined && (m["pixelText"] !== true || !hasText))
      fail("sync pixelText requires split digests and must be true.");
    // Key order preserves the released bytes on re-export.
    const out: HistorySyncMark = {
      seq: int(m["seq"], "sync seq"),
      tick: int(m["tick"], "sync tick"),
      cycle: int(m["cycle"], "sync cycle"),
      digest: text(m["digest"], "sync digest", 64),
      ...(hasState
        ? {
            state: text(m["state"], "sync state digest", 64),
            text: text(m["text"], "sync text digest", 64),
          }
        : {}),
      ...(m["pixelText"] === true ? { pixelText: true as const } : {}),
      room: int(m["room"], "sync room", 255),
      score: int(m["score"], "sync score", 0xffff),
      patchGeneration: int(m["patchGeneration"], "sync patchGeneration"),
      modal: m["modal"] === null ? null : text(m["modal"], "sync modal", 64),
    };
    return out;
  });
}

function fingerprint(value: unknown): HistoryFingerprint {
  if (!isObj(value)) fail("fingerprint must be an object.");
  const v = int(value["v"], "fingerprint v", 0xffff);
  // A newer fingerprint is a newer recorder, not a mismatched state.
  if (v !== HISTORY_FINGERPRINT_VERSION)
    fail(`fingerprint version ${v} is not supported by this version of the app.`);
  return { v, hash: text(value["hash"], "fingerprint hash", 64) };
}

function readJoystick(value: unknown): JoystickSample | null {
  if (value === null) return null;
  if (!isJoystickSample(value, 65535)) fail("joystick input is invalid.");
  return { ...value };
}

function anchor(value: unknown, options?: { allowWindow?: boolean }): HistoryAnchor {
  if (!isObj(value)) fail("anchor must be an object.");
  const reason = value["reason"];
  if (!["boot", "room", "autosave", "flush", "pause", "resume"].includes(String(reason)))
    fail("anchor reason is invalid.");
  const out: Omit<HistoryAnchor, "fingerprint"> = {
    seq: int(value["seq"], "anchor seq"),
    tick: int(value["tick"], "anchor tick"),
    cycle: int(value["cycle"], "anchor cycle"),
    reason: reason as HistoryAnchor["reason"],
    image: b64(value["image"], "anchor image"),
    replay: (() => {
      try {
        return validateEngineReplayState(value["replay"], options);
      } catch (error) {
        if (error instanceof Error && error.message.includes("requires recording version 3"))
          return fail(error.message);
        return fail("anchor.replay must be a valid engine replay state.");
      }
    })(),
    inputQueue: numberList(value["inputQueue"], "anchor inputQueue"),
    directionQueue: numberList(value["directionQueue"], "anchor directionQueue"),
    inputLines: stringList(value["inputLines"], "anchor inputLines"),
    ...(value["deferredInput"] !== undefined
      ? { deferredInput: deferredInput(value["deferredInput"]) }
      : {}),
    ...(value["clickQueue"] !== undefined
      ? { clickQueue: clickPairs(value["clickQueue"], "anchor clickQueue") }
      : {}),
    ...(value["joystick"] !== undefined ? { joystick: readJoystick(value["joystick"]) } : {}),
    requestSerial: int(value["requestSerial"], "anchor requestSerial"),
    rng: int(value["rng"], "anchor rng", 0xffff),
    ...(value["rngPolicy"] !== undefined ? { rngPolicy: readRngPolicy(value["rngPolicy"]) } : {}),
    clock: clock(value["clock"]),
    ...(value["soundRemainder"] !== undefined
      ? { soundRemainder: num(value["soundRemainder"], "anchor soundRemainder", 1000) }
      : {}),
    soundDevice: int(value["soundDevice"], "anchor soundDevice", 0xff),
    resourceSet: text(value["resourceSet"], "anchor resourceSet", MAX_HISTORY_STRING),
    patchGeneration: int(value["patchGeneration"], "anchor patchGeneration"),
  };
  const stamp = fingerprint(value["fingerprint"]);
  if (historyFingerprint(historyAnchorSemantic(out)).hash !== stamp.hash)
    fail("anchor fingerprint does not match its recorded state.");
  return { ...out, fingerprint: stamp };
}

function profileId(value: unknown, label = "boot profile"): ProfileId {
  if (typeof value !== "string" || !Object.hasOwn(PROFILES, value))
    fail(`${label} must be a known interpreter profile.`);
  return value as ProfileId;
}

function projectDocuments(value: unknown): HistoryProjectDocuments {
  if (!isObj(value)) fail("project documents must be an object.");
  const documents = readProjectWorkspace(value["documents"]);
  const documentId = value["documentId"];
  if (typeof documentId !== "string" || projectDocumentId(documents, sha256Hex) !== documentId)
    fail("project document identity differs from its documents.");
  return { documents: writeProjectWorkspace(documents), documentId };
}

/** Validate a standalone boot record (a retained original carried over messages). */
export function validateHistoryBoot(
  value: unknown,
  options?: { allowWindow?: boolean },
): HistoryBoot {
  if (!isObj(value)) fail("boot must be an object.");
  if (
    value["amigaRegion"] !== undefined &&
    value["amigaRegion"] !== "pal" &&
    value["amigaRegion"] !== "ntsc"
  )
    fail("boot region must be ntsc or pal.");
  if (value["pcDisplay"] !== undefined && value["pcDisplay"] !== "cga-rgb")
    fail("boot display must be cga-rgb.");
  if (value["legacyRoomMemory"] !== undefined && value["legacyRoomMemory"] !== true)
    fail("boot legacyRoomMemory must be true.");
  if (value["adoptDeclaredScriptSize"] !== undefined && value["adoptDeclaredScriptSize"] !== true)
    fail("boot adoptDeclaredScriptSize must be true.");
  if (
    value["replayBehavior"] !== undefined &&
    value["replayBehavior"] !== "1.2.5" &&
    value["replayBehavior"] !== "1.2.6"
  )
    fail("boot replay behavior is unknown.");
  const files = value["files"];
  if (!isObj(files) || Object.keys(files).length > 1024) fail("boot.files must be a bounded map.");
  const out: Omit<HistoryBoot, "fingerprint"> = {
    files: Object.fromEntries(
      Object.entries(files).map(([name, data]) => {
        if (!/^[A-Z0-9._-]+$/i.test(name)) fail("boot file name is invalid.");
        return [name, b64(data, `boot file ${name}`)];
      }),
    ),
    ...(value["replayBehavior"] !== undefined
      ? { replayBehavior: value["replayBehavior"] as "1.2.5" | "1.2.6" }
      : {}),
    dictionary: dictionary(value["dictionary"]),
    authorRooms: value["authorRooms"] === true,
    ...(value["profile"] !== undefined ? { profile: profileId(value["profile"]) } : {}),
    ...(value["amigaRegion"] !== undefined
      ? { amigaRegion: value["amigaRegion"] as "ntsc" | "pal" }
      : {}),
    ...(value["pcDisplay"] === "cga-rgb" ? { pcDisplay: "cga-rgb" as const } : {}),
    ...(value["legacyRoomMemory"] === true ? { legacyRoomMemory: true as const } : {}),
    ...(value["adoptDeclaredScriptSize"] === true
      ? { adoptDeclaredScriptSize: true as const }
      : {}),
    rng: int(value["rng"], "boot rng", 0xffff),
    ...(value["rngPolicy"] !== undefined ? { rngPolicy: readRngPolicy(value["rngPolicy"]) } : {}),
    ...(value["resumedFrom"] !== undefined
      ? {
          resumedFrom: (() => {
            const r = value["resumedFrom"];
            if (!isObj(r)) fail("boot.resumedFrom must be an object.");
            return {
              segment: text(r["segment"], "resumedFrom segment", 64),
              seq: int(r["seq"], "resumedFrom seq"),
              tick: int(r["tick"], "resumedFrom tick"),
            };
          })(),
        }
      : {}),
    soundDevice: int(value["soundDevice"], "boot soundDevice", 0xff),
    resourceSet: text(value["resourceSet"], "boot resourceSet", MAX_HISTORY_STRING),
    requestSerial: int(value["requestSerial"], "boot requestSerial"),
  };
  if (value["project"] !== undefined) out.project = projectDocuments(value["project"]);
  if (value["image"] !== undefined) out.image = b64(value["image"], "boot image");
  if (value["replay"] !== undefined) {
    try {
      out.replay = validateEngineReplayState(value["replay"], options);
    } catch (error) {
      if (error instanceof Error && error.message.includes("requires recording version 3"))
        fail(error.message);
      fail("boot.replay must be a valid engine replay state.");
    }
  }
  if (value["menus"] !== undefined) out.menus = menus(value["menus"]);
  if (value["inputQueue"] !== undefined)
    out.inputQueue = numberList(value["inputQueue"], "boot inputQueue");
  if (value["directionQueue"] !== undefined)
    out.directionQueue = numberList(value["directionQueue"], "boot directionQueue");
  if (value["inputLines"] !== undefined)
    out.inputLines = stringList(value["inputLines"], "boot inputLines");
  if (value["deferredInput"] !== undefined)
    out.deferredInput = deferredInput(value["deferredInput"]);
  if (value["clickQueue"] !== undefined)
    out.clickQueue = clickPairs(value["clickQueue"], "boot clickQueue");
  if (value["joystick"] !== undefined) out.joystick = readJoystick(value["joystick"]);
  if (value["clock"] !== undefined) out.clock = clock(value["clock"]);
  if (value["soundRemainder"] !== undefined)
    out.soundRemainder = num(value["soundRemainder"], "boot soundRemainder", 1000);
  const stamp = fingerprint(value["fingerprint"]);
  if (historyFingerprint(historyBootSemantic({ ...out, fingerprint: stamp })).hash !== stamp.hash)
    fail("boot fingerprint does not match its recorded state.");
  return { ...out, fingerprint: stamp };
}

/** Validate untrusted history data (a project archive's HISTORY.JSON). */
export function validateHistoryRecording(value: unknown): HistoryRecording {
  if (!isObj(value)) fail("recording must be an object.");
  const version = value["version"];
  if (typeof version !== "number" || HISTORY_END_REASONS[version] === undefined)
    fail(`unsupported version ${String(version)}.`);
  const endReasons = HISTORY_END_REASONS[version]!;
  const allowWindow = version >= 3;
  const segments = value["segments"];
  if (!Array.isArray(segments) || segments.length > 4096) fail("segments must be a bounded list.");
  const rawIdentity = value["identity"];
  const rawRevision =
    isObj(rawIdentity) && typeof rawIdentity["revision"] === "string"
      ? rawIdentity["revision"].toLowerCase()
      : undefined;
  const identity = gameIdentity(
    isObj(rawIdentity) && rawRevision !== undefined
      ? { project: rawIdentity["project"], revision: rawRevision }
      : rawIdentity,
  );
  if (identity === null) fail("recording identity is invalid.");
  return {
    version,
    identity,
    profile: profileId(value["profile"], "recording profile"),
    resourceSet: text(value["resourceSet"], "resourceSet", MAX_HISTORY_STRING),
    startedAt: int(value["startedAt"], "startedAt"),
    ...(value["dropped"] !== undefined ? { dropped: int(value["dropped"], "dropped") } : {}),
    segments: segments.map((s): HistorySegment => {
      if (!isObj(s)) fail("segment must be an object.");
      let segmentVersion: number | undefined;
      if (s["version"] !== undefined) {
        const sv = s["version"];
        if (typeof sv !== "number" || HISTORY_END_REASONS[sv] === undefined || sv > version)
          fail(`unsupported segment version ${String(sv)}.`);
        segmentVersion = sv;
      }
      if ((segmentVersion ?? version) < 2 && isObj(s["boot"]) && s["boot"]["project"] !== undefined)
        fail("project documents require recording version 2.");
      const segment: HistorySegment = {
        id: text(s["id"], "segment id", 64),
        ...(segmentVersion !== undefined ? { version: segmentVersion } : {}),
        boot: validateHistoryBoot(s["boot"], { allowWindow }),
        anchors: Array.isArray(s["anchors"])
          ? s["anchors"].map((a) => anchor(a, { allowWindow }))
          : fail("anchors must be a list."),
        events: events(s["events"], endReasons, version),
        marks: roomMarks(s["marks"]),
        sync: syncMarks(s["sync"]),
        ...(s["clock"] !== undefined ? { clock: clockRuns(s["clock"]) } : {}),
      };
      if (s["end"] !== undefined) {
        const e = s["end"];
        if (!isObj(e)) fail("segment end must be an object.");
        const reason = e["reason"];
        if (!endReasons.has(reason as HistoryEndReason)) fail("end reason is invalid.");
        segment.end = {
          seq: int(e["seq"], "end seq"),
          tick: int(e["tick"], "end tick"),
          cycle: int(e["cycle"], "end cycle"),
          reason: reason as HistoryEndReason,
        };
      }
      checkSeqOrder(segment.events, "events", true);
      checkSeqOrder(segment.marks, "marks", false);
      checkSeqOrder(segment.sync, "sync marks", false);
      checkSeqOrder(segment.anchors, "anchors", false);
      return segment;
    }),
  };
}
