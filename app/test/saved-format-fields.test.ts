/**
 * Every field name the app saves, listed. A saved field is a promise for all of
 * 1.x (AGENTS.md, "Release contract"), so adding one has to be a visible edit
 * to a list here, made after the owner's decision.
 *
 * The names are read from what the real writers write. The inputs are typed
 * with `Complete<>`, which makes every optional field required: a field added
 * to a saved type fails `typecheck:app` here until the input carries it, and
 * then fails the matching test until its name is listed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  HistoryEventCause,
  HistoryRecording,
  HistorySegment,
} from "../../src/agent/history.ts";
import type {
  EngineReplayState,
  ParkedContinuation,
  SerializedSavedRect,
} from "../../src/runtime/replayState.ts";
import type { AgentChat, AgentChats, AgentResult } from "../../src/agent/chats.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import type { AuthoringState } from "../../src/authoring/authoringState.ts";
import { projectContentHash } from "../../src/authoring/projectContent.ts";
import {
  projectCommitId,
  type ProjectHistoryState,
} from "../../src/authoring/projectHistoryData.ts";
import {
  writeProjectHistory,
  type PortableProjectHistory,
} from "../../src/authoring/projectHistoryCodec.ts";
import { writeProjectRecovery } from "../../src/authoring/projectRecoveryCodec.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { requireProjectId, requireResourceRevision } from "../../src/gameIdentity.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { historyArchiveData, type ProjectHistory } from "../src/archive/historyArchive.ts";
import { gameEntries } from "../src/archive/projectArchiveShared.ts";
import { collectProjectArchiveEntries } from "../src/archive/projectArchiveWriter.ts";
import type { CachedGameData } from "../src/project/gameTypes.ts";
import { writeAgentTask, type AgentTaskContent } from "../src/project/agentTaskRecords.ts";
import { commitProject } from "../src/project/gameStorage.ts";
import { saveProjectDraft } from "../src/project/projectDrafts.ts";
import { importedPartDraftRows } from "../src/project/projectPartDraftRecords.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { testProjectId } from "./identity.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { collectSegments, gameContainer, workerHarness } from "./worker-ctx.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";

const records = installIndexedDbFixture();
const cache = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => cache.set(key, value),
    removeItem: (key: string) => cache.delete(key),
  },
});

const RELEASE_RULE =
  "A saved field is permanent for all of 1.x. Read the Release contract in AGENTS.md and get " +
  "the owner's decision first; then list the name in app/test/saved-format-fields.test.ts.";

/** Object path to the field names found there, space separated. */
type FieldTable = Record<string, string>;

// Adding a field is one word in the row for the object that gains it.

/** A resume point, wherever HISTORY.JSON keeps one. */
function bootFields(at: string): FieldTable {
  return {
    [at]:
      "project files dictionary authorRooms profile amigaRegion pcDisplay replayBehavior " +
      "adoptDeclaredScriptSize legacyRoomMemory resumedFrom image replay menus inputQueue " +
      "directionQueue inputLines clickQueue joystick rng rngPolicy clock soundRemainder " +
      "soundDevice resourceSet requestSerial fingerprint",
    [`${at}.project`]: "documents documentId",
    ...workspaceFields(`${at}.project.documents`),
    [`${at}.resumedFrom`]: "segment seq tick",
    [`${at}.menus`]: "headings finalized heading requested",
    [`${at}.menus.headings[]`]: "title enabled current items",
    [`${at}.menus.headings[].items[]`]: "text id enabled",
    ...resumeFields(at),
  };
}

/** A parked window's covered cells and frame. */
function savedRectFields(at: string): FieldTable {
  return {
    [at]: "written top left bottom right cells pixelCover window",
    [`${at}.window`]: "geometry textTop textLeft textRows textCols x0 y0 x1 y1 seq erased gadgets",
    [`${at}.window.gadgets[]`]: "x0 y0 x1 y1 pen label",
    [`${at}.window.gadgets[].label`]: "x0 y0 x1 y1",
  };
}

/** Each kind of window a resume point can be parked on. */
function modalFields(at: string): FieldTable {
  return {
    [`${at}<print>`]: "kind saved remainingMs pauseClock",
    ...savedRectFields(`${at}<print>.saved`),
    [`${at}<inventory>`]: "kind saved items slots selected interactive",
    ...savedRectFields(`${at}<inventory>.saved`),
    [`${at}<inventory>.items[]`]: "num name",
    [`${at}<inventory>.slots[]`]: "row col",
    [`${at}<menu>`]: "kind saved native",
    ...savedRectFields(`${at}<menu>.saved`),
    [`${at}<menu>.native`]: "heading item sticky",
    [`${at}<showObj>`]: "kind saved view",
    ...savedRectFields(`${at}<showObj>.saved`),
    [`${at}<showPri>`]: "kind",
    [`${at}<shake>`]: "kind steps step elapsedMs palette",
    [`${at}<dissolve>`]: "kind elapsedMs durationMs skipRows from",
  };
}

/** What a boot and an anchor both carry. */
function resumeFields(at: string): FieldTable {
  return {
    [`${at}.replay`]:
      "version joystick amigaRegion pcDisplay monitorType priorityTableRebuilt booterClockPhase " +
      "pictureRevealInstant clockRemainderMs pictureShown terminated statusRefreshRequested " +
      "priorityBase key egoHidden inputReady saidMatched controllers parsedWords " +
      "parsedWordTexts parserCount lastInputLine editLine acceptedLine inputWidthCap " +
      "pendingController inputQueue menu menuFinalized menuHeading menuRequested menuGate " +
      "releaseGate objectExtras viewCache gameSignature sound patchGeneration continuation",
    [`${at}.replay.sound`]: "num doneFlag playback",
    [`${at}.replay.sound.playback`]: "device active fade channels",
    [`${at}.replay.sound.playback.fade`]: "pace countdown budget",
    [`${at}.replay.sound.playback.channels[]`]:
      "cursor countdown terminated base envelopeIndex envelopeValue",
    [`${at}.replay.continuation`]: "frames modals persistentWindow keyWait",
    [`${at}.replay.continuation.frames[]`]: "logic pc hash",
    [`${at}.replay.continuation.keyWait`]: "condPc outcomes haveKeyPolls",
    ...savedRectFields(`${at}.replay.continuation.persistentWindow`),
    ...modalFields(`${at}.replay.continuation.modals[]`),
    [`${at}.replay.joystick`]:
      "enabled clockMs thresholds direction buttons calibration pendingInit",
    [`${at}.replay.joystick.buttons[]`]: "state deadline",
    [`${at}.replay.inputQueue[]`]: "type value mapOnConsume",
    [`${at}.replay.menu[]`]: "title enabled current items",
    [`${at}.replay.menu[].items[]`]: "text id enabled",
    [`${at}.replay.objectExtras[]`]: "priority",
    [`${at}.replay.viewCache`]: "loaded order loops",
    [`${at}.replay.viewCache.loops.*`]: "loops cels",
    [`${at}.replay.viewCache.loops.*.loops[]`]: "o m",
    [`${at}.joystick`]: "x y button1 button2",
    [`${at}.rngPolicy`]: "kind next cursor untilRoomChange",
    [`${at}.clock`]: "remainder increments paused",
    [`${at}.fingerprint`]: "v hash",
  };
}

/** The source documents envelope, wherever it is embedded. */
function workspaceFields(at: string): FieldTable {
  return {
    [at]: "format version documents",
    [`${at}.documents[]`]: "key content",
    [`${at}.documents[].content`]: "type text bytes",
  };
}

/** Unfinished work kept in a project body or a workspace draft. */
function recoveryFields(at: string): FieldTable {
  return {
    [at]: "format version base documents operations",
    [`${at}.base`]: "revision authoring profileId",
    [`${at}.documents[]`]: "key version content",
    [`${at}.documents[].content`]: "type text bytes",
    [`${at}.operations[]`]: "keys",
  };
}

const CAUSE = "recording.segments[].events[].cause";

/** HISTORY.JSON: the recording with its kept branches and bookmarks. */
const HISTORY_FIELDS: FieldTable = {
  "": "format version recording branches staged bookmarks",
  recording: "version identity profile resourceSet startedAt dropped segments",
  "recording.identity": "project revision",
  "recording.segments[]": "id version boot anchors events marks sync clock end",
  ...bootFields("recording.segments[].boot"),
  "recording.segments[].anchors[]":
    "seq tick cycle reason image replay inputQueue directionQueue inputLines clickQueue " +
    "joystick requestSerial rng rngPolicy clock soundRemainder soundDevice resourceSet " +
    "patchGeneration fingerprint",
  ...resumeFields("recording.segments[].anchors[]"),
  "recording.segments[].events[]": "seq tick cycle cause",
  [`${CAUSE}<key>`]: "kind code",
  [`${CAUSE}<direction>`]: "kind dir",
  [`${CAUSE}<release>`]: "kind",
  [`${CAUSE}<click>`]: "kind x y",
  [`${CAUSE}<menu>`]: "kind op x y sticky",
  [`${CAUSE}<joystick>`]: "kind sample",
  [`${CAUSE}<joystick>.sample`]: "x y button1 button2",
  [`${CAUSE}<input>`]: "kind text",
  [`${CAUSE}<edit>`]: "kind text",
  [`${CAUSE}<dismiss>`]: "kind",
  [`${CAUSE}<answer>`]: "kind op request response room prepared patch",
  [`${CAUSE}<answer>.patch`]: "resources words object tests",
  [`${CAUSE}<answer>.patch.resources[]`]: "kind num data",
  [`${CAUSE}<projectImage>`]: "kind files documents documentId nativeChanged",
  ...workspaceFields(`${CAUSE}<projectImage>.documents`),
  [`${CAUSE}<patch>`]: "kind resource num data",
  [`${CAUSE}<patchMeta>`]: "kind words object tests",
  [`${CAUSE}<reenter>`]: "kind room",
  [`${CAUSE}<restart>`]: "kind",
  [`${CAUSE}<pause>`]: "kind paused",
  [`${CAUSE}<sound>`]: "kind enabled",
  [`${CAUSE}<clock>`]: "kind ticks",
  [`${CAUSE}<device>`]: "kind device",
  [`${CAUSE}<debugWrite>`]: "kind vars flags",
  [`${CAUSE}<authoring>`]: "kind snapshot",
  [`${CAUSE}<reseed>`]: "kind value",
  [`${CAUSE}<end>`]: "kind reason",
  "recording.segments[].marks[]": "seq tick cycle room via edge",
  "recording.segments[].sync[]":
    "seq tick cycle digest state text pixelText room score patchGeneration modal",
  "recording.segments[].clock[]": "tick n sound cycle",
  "recording.segments[].end": "seq tick cycle reason",
  "branches[]": "id boot from retainedAt session",
  ...bootFields("branches[].boot"),
  "branches[].from": "segment seq tick",
  "staged[]": "id boot from retainedAt session",
  ...bootFields("staged[].boot"),
  "staged[].from": "segment seq tick",
  "bookmarks[]": "segment seq tick label at",
};

const RESULT = "chats.chats[].messages[].result";

/** A change the Agent holds for review. */
function reviewFields(at: string): FieldTable {
  return {
    [at]: "label messageId baseRevision baseDocumentId baseCommit base baseImage candidate",
    ...workspaceFields(`${at}.base`),
    ...workspaceFields(`${at}.baseImage`),
    ...workspaceFields(`${at}.candidate`),
  };
}

const LAUNCH = "authoringState.authoring.world.launches.*";

const PROJECT_JSON_FIELDS: FieldTable = {
  "":
    "authoringConventions format version chats projectHistory provider model sessionId " +
    "conversation conversationHistory authoringState recoveryDraft workspace references",
  authoringConventions: "version legacyRoomMemory",
  chats: "format version active chats",
  "chats.chats[]":
    "id title provider model transcript messages background archived summary pendingReview " +
    "sessionId",
  "chats.chats[].messages[]":
    "id role text context request taskId delivery result spend review testReport " +
    "beforeCommit commit",
  "chats.chats[].messages[].request": "id mode capability profileId documentId revision context",
  "chats.chats[].messages[].spend": "amount budget priceKnown incomplete",
  ...reviewFields("chats.chats[].messages[].review"),
  ...reviewFields("chats.chats[].pendingReview"),
  [`${RESULT}<changes>`]: "kind documentId resources status",
  [`${RESULT}<resources>`]: "kind documentId resources snapshot resourceSnapshots profileId",
  ...workspaceFields(`${RESULT}<resources>.snapshot`),
  ...workspaceFields(`${RESULT}<resources>.resourceSnapshots.*`),
  [`${RESULT}<commands>`]: "kind commands",
  [`${RESULT}<table>`]: "kind columns rows",
  [`${RESULT}<diagnostics>`]: "kind items",
  [`${RESULT}<diagnostics>.items[]`]: "message resource",
  projectHistory: "format version prunedParents blobs commits cursor future tags",
  "projectHistory.blobs.*": "type text",
  "projectHistory.commits[]":
    "id parent documents changed label origin author time chatId messageId",
  conversation: "formatVersion messages",
  "conversationHistory[]": "provider model transcript",
  authoringState: "chat authoring sources",
  "authoringState.authoring": "version music bindings world",
  "authoringState.authoring.music.*": "revision tempo",
  "authoringState.authoring.bindings.*": "kind num logic evidence",
  "authoringState.authoring.bindings.*.evidence[]": "logic line role text nearbyMessages",
  "authoringState.authoring.world": "rooms facts quests launches",
  "authoringState.authoring.world.rooms.*": "title description exits titleIsDefault",
  "authoringState.authoring.world.quests.*": "description requires completedFlag",
  [LAUNCH]: "selected entries",
  [`${LAUNCH}.entries[]`]: "id name note cameFrom flags variables items hero seed",
  [`${LAUNCH}.entries[].cameFrom`]: "room edge",
  [`${LAUNCH}.entries[].hero`]: "x y",
  "authoringState.sources": "logics pictures views sounds",
  ...recoveryFields("recoveryDraft"),
  ...workspaceFields("workspace"),
  "references[]": "id kind target brief images attachedAt origin stale sheet staged",
  "references[].images[]": "facing mime width height",
  "references[].attachedAt": "project revision",
  "references[].origin": "project revision",
  "references[].sheet": "poses celHeight symmetric",
  "references[].staged": "num payload input loops warnings substitutions",
  "references[].staged.loops[]": "facing cels",
  "references[].staged.loops[].cels[]": "width height",
};

const GAME_JSON_FIELDS: FieldTable = {
  "": "format version metadata title authoringConventions profile roomGeneration workInProgress",
  metadata: "description author license parent",
  "metadata.parent": "project revision",
  authoringConventions: "version legacyRoomMemory",
};

/**
 * The browser's records of unfinished work. `partDraft` is one edited part,
 * as its stored row and its synchronous journal copy write it.
 */
const DRAFT_FIELDS: FieldTable = {
  partDraft:
    "projectId format version key lifetime receipt parent baseImage basePart content editVersion " +
    "operation renumber writing provisional seedReceipt deletion arrival",
  "partDraft.renumber": "from to commit before after owner applied worldBase worldBefore",
  "partDraft.arrival": "from to commit before after owner sourceParent parent receipt",
  "partDraft.deletion": "parent move",
  "partDraft.deletion.move": "key receipt parent",
  ...workspaceFields("partDraft.content"),
  partDraftList: "projectId format version keys discarded retired",
  workspaceDraft: "projectId format version workspaceId receipt expected recovery",
  "workspaceDraft.receipt": "incarnation sequence",
  "workspaceDraft.expected": "generation lifetime",
  ...recoveryFields("workspaceDraft.recovery"),
  workspaceDraftList: "projectId format version workspaces",
};

/** The browser's record of an Agent task that has not finished. */
const AGENT_TASK_FIELDS: FieldTable = {
  "":
    "projectId format version savedAt lifetime chatId provider model decisions transcript received " +
    "answers awaitingAnswer label changes review spend",
  "answers[]": "text needsHandover",
  "changes[]": "key before content",
  spend: "amount budget allowance priceKnown incomplete",
};

// ---------- reading names ----------

interface Shape {
  /** Objects keyed by data (file names, numbers, ids): the keys are not field names. */
  readonly maps?: readonly string[];
  /** Values with their own format, or free-form ones: not walked. */
  readonly opaque?: readonly string[];
  /** Unions, listed per variant by this discriminating field. */
  readonly variants?: Readonly<Record<string, string>>;
}

type Found = Map<string, Set<string>>;

function collect(value: unknown, shape: Shape, path = "", found: Found = new Map()): Found {
  if (shape.opaque?.includes(path)) return found;
  if (Array.isArray(value)) {
    for (const item of value) collect(item, shape, `${path}[]`, found);
  } else if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    const entries = Object.entries(value).filter(([, child]) => child !== undefined);
    if (shape.maps?.includes(path)) {
      for (const [, child] of entries) collect(child, shape, `${path}.*`, found);
      return found;
    }
    const tag = shape.variants?.[path];
    const at = tag ? `${path}<${String((value as Record<string, unknown>)[tag])}>` : path;
    const names = found.get(at) ?? new Set<string>();
    found.set(at, names);
    for (const [name, child] of entries) {
      names.add(name);
      collect(child, shape, at ? `${at}.${name}` : name, found);
    }
  }
  return found;
}

function words(list: string | undefined): string[] {
  return list ? list.split(" ") : [];
}

function assertFields(format: string, found: Found, listed: FieldTable): void {
  const problems: string[] = [];
  for (const path of new Set([...found.keys(), ...Object.keys(listed)])) {
    const written = found.get(path) ?? new Set<string>();
    const known = new Set(words(listed[path]));
    const where = path || "(top level)";
    for (const name of written)
      if (!known.has(name)) problems.push(`new saved field "${name}" at ${where}`);
    for (const name of known)
      if (!written.has(name)) problems.push(`listed field "${name}" at ${where} was not written`);
  }
  assert.deepEqual(problems, [], `${format}: ${RELEASE_RULE}`);
}

/** `T` with every optional field required. */
type Complete<T> = T extends string | number | boolean | Uint8Array | null | undefined
  ? T
  : unknown extends T
    ? T
    : { [K in keyof T]-?: Complete<Exclude<T[K], undefined>> };

// ---------- shared values ----------

const HASH = "a".repeat(64);
const PROJECT = requireProjectId("saved-fields");
const IDENTITY = { project: PROJECT, revision: requireResourceRevision(HASH) };
const WORKSPACE = writeProjectWorkspace({
  notes: "text",
  "picture:1": new Uint8Array([0xff]),
});

// ---------- History ----------

type Boot = Complete<HistorySegment["boot"]>;
type Anchor = Complete<HistorySegment["anchors"][number]>;

const JOYSTICK = { x: 0, y: 0, button1: false, button2: false };
/** A parked window: what it covers and the frame drawn around it. */
const SAVED: Complete<SerializedSavedRect> = {
  written: [0],
  top: 0,
  left: 0,
  bottom: 0,
  right: 0,
  cells: [0],
  pixelCover: "0",
  window: {
    geometry: "pc",
    textTop: 0,
    textLeft: 0,
    textRows: 1,
    textCols: 1,
    x0: 0,
    y0: 0,
    x1: 1,
    y1: 1,
    seq: 0,
    erased: [0],
    gadgets: [{ x0: 0, y0: 0, x1: 1, y1: 1, pen: 1, label: { x0: 0, y0: 0, x1: 1, y1: 1 } }],
  },
};

/** One parked modal of every kind. */
const MODALS: {
  [K in ParkedContinuation["modals"][number]["kind"]]: Complete<
    Extract<ParkedContinuation["modals"][number], { kind: K }>
  >;
} = {
  print: { kind: "print", saved: SAVED, remainingMs: 1, pauseClock: true },
  inventory: {
    kind: "inventory",
    saved: SAVED,
    items: [{ num: 1, name: "key" }],
    slots: [{ row: 0, col: 0 }],
    selected: 0,
    interactive: true,
  },
  menu: { kind: "menu", saved: SAVED, native: { heading: 0, item: 0, sticky: false } },
  showObj: { kind: "showObj", saved: SAVED, view: 1 },
  showPri: { kind: "showPri" },
  shake: { kind: "shake", steps: 1, step: 0, elapsedMs: 0, palette: [0] },
  dissolve: { kind: "dissolve", elapsedMs: 0, durationMs: 1, skipRows: false, from: "0" },
};

const REPLAY: Complete<EngineReplayState> = {
  version: 2,
  joystick: {
    enabled: true,
    clockMs: 0,
    thresholds: [1],
    direction: 0,
    buttons: [{ state: 0, deadline: 0 }],
    calibration: 0,
    pendingInit: true,
  },
  amigaRegion: "pal",
  pcDisplay: "cga-rgb",
  monitorType: 0,
  priorityTableRebuilt: true,
  booterClockPhase: 1,
  pictureRevealInstant: true,
  clockRemainderMs: 0,
  pictureShown: true,
  terminated: false,
  statusRefreshRequested: false,
  priorityBase: 48,
  key: 0,
  egoHidden: 0,
  inputReady: 0,
  saidMatched: 0,
  controllers: [0],
  parsedWords: [1],
  parsedWordTexts: ["look"],
  parserCount: 1,
  lastInputLine: "look",
  editLine: "",
  acceptedLine: "look",
  inputWidthCap: 1,
  pendingController: 1,
  inputQueue: [{ type: 1, value: 13, mapOnConsume: true }],
  menu: [
    { title: "File", enabled: true, current: 0, items: [{ text: "Save", id: 1, enabled: true }] },
  ],
  menuFinalized: true,
  menuHeading: 0,
  menuRequested: false,
  menuGate: 0,
  releaseGate: 0,
  objectExtras: [{ priority: 4 }],
  viewCache: {
    loaded: [1],
    order: [1],
    loops: { "1": { loops: [{ o: 0, m: false }], cels: [true] } },
  },
  gameSignature: "GAME",
  sound: {
    num: 1,
    doneFlag: 1,
    playback: {
      device: 1,
      active: true,
      fade: { pace: 1, countdown: 1, budget: 1 },
      channels: [
        {
          cursor: 0,
          countdown: 0,
          terminated: false,
          base: 0,
          envelopeIndex: 0,
          envelopeValue: 0,
        },
      ],
    },
  },
  patchGeneration: 0,
  continuation: {
    frames: [{ logic: 0, pc: 0, hash: 0 }],
    modals: Object.values(MODALS),
    persistentWindow: SAVED,
    keyWait: { condPc: 0, outcomes: [[0, true]], haveKeyPolls: 1 },
  },
};

const MENUS: Boot["menus"] = {
  headings: [
    { title: "File", enabled: true, current: 0, items: [{ text: "Save", id: 1, enabled: true }] },
  ],
  finalized: true,
  heading: 0,
  requested: false,
};
const CLOCK = { remainder: 0, increments: 0, paused: false };
const RNG_POLICY = { kind: "sequence", next: 1, cursor: 0, untilRoomChange: true } as const;
const FINGERPRINT = { v: 1, hash: "0".repeat(16) };

const BOOT: Boot = {
  project: { documents: WORKSPACE, documentId: HASH },
  files: { "VOL.0": "eA==" },
  dictionary: [["look", 1]],
  authorRooms: true,
  profile: "2.936",
  amigaRegion: "pal",
  pcDisplay: "cga-rgb",
  replayBehavior: "1.2.6",
  adoptDeclaredScriptSize: true,
  legacyRoomMemory: true,
  resumedFrom: { segment: "s0", seq: 0, tick: 0 },
  image: "eA==",
  replay: REPLAY,
  menus: MENUS,
  inputQueue: [1],
  directionQueue: [1],
  inputLines: ["look"],
  clickQueue: [[1, 2]],
  joystick: JOYSTICK,
  rng: 7,
  rngPolicy: RNG_POLICY,
  clock: CLOCK,
  soundRemainder: 0,
  soundDevice: 1,
  resourceSet: "set",
  requestSerial: 0,
  fingerprint: FINGERPRINT,
};

const ANCHOR: Anchor = {
  seq: 0,
  tick: 0,
  cycle: 0,
  reason: "boot",
  image: "eA==",
  replay: REPLAY,
  inputQueue: [1],
  directionQueue: [1],
  inputLines: ["look"],
  clickQueue: [[1, 2]],
  joystick: JOYSTICK,
  requestSerial: 0,
  rng: 7,
  rngPolicy: RNG_POLICY,
  clock: CLOCK,
  soundRemainder: 0,
  soundDevice: 1,
  resourceSet: "set",
  patchGeneration: 0,
  fingerprint: FINGERPRINT,
};

/** One event of every kind; a new kind or a new field on one fails the type check. */
const CAUSES: {
  [K in HistoryEventCause["kind"]]: Complete<Extract<HistoryEventCause, { kind: K }>>;
} = {
  key: { kind: "key", code: 65 },
  direction: { kind: "direction", dir: 1 },
  release: { kind: "release" },
  click: { kind: "click", x: 1, y: 1 },
  menu: { kind: "menu", op: "open", x: 1, y: 1, sticky: false },
  joystick: { kind: "joystick", sample: JOYSTICK },
  input: { kind: "input", text: "look" },
  edit: { kind: "edit", text: "loo" },
  dismiss: { kind: "dismiss" },
  answer: {
    kind: "answer",
    op: "room",
    request: 1,
    response: "ok",
    room: 2,
    prepared: true,
    patch: {
      resources: [{ kind: "logic", num: 2, data: "eA==" }],
      words: "eA==",
      object: "eA==",
      tests: "eA==",
    },
  },
  projectImage: {
    kind: "projectImage",
    files: { "VOL.0": "eA==" },
    documents: WORKSPACE,
    documentId: HASH,
    nativeChanged: true,
  },
  patch: { kind: "patch", resource: "logic", num: 1, data: "eA==" },
  patchMeta: { kind: "patchMeta", words: "eA==", object: "eA==", tests: "eA==" },
  reenter: { kind: "reenter", room: 1 },
  restart: { kind: "restart" },
  pause: { kind: "pause", paused: true },
  sound: { kind: "sound", enabled: true },
  clock: { kind: "clock", ticks: 1 },
  device: { kind: "device", device: 1 },
  debugWrite: { kind: "debugWrite", vars: [[1, 1]], flags: [[1, 1]] },
  authoring: { kind: "authoring", snapshot: {} },
  reseed: { kind: "reseed", value: 1 },
  end: { kind: "end", reason: "quit" },
};

const MARK = { seq: 0, tick: 0, cycle: 0 };
const RECORDING: Complete<HistoryRecording> = {
  version: 3,
  identity: IDENTITY,
  profile: "2.936",
  resourceSet: "set",
  startedAt: 1,
  dropped: 1,
  segments: [
    {
      id: "s1",
      version: 3,
      boot: BOOT,
      anchors: [ANCHOR],
      events: Object.values(CAUSES).map((cause, seq) => ({ seq, tick: 0, cycle: 0, cause })),
      marks: [{ ...MARK, room: 1, via: "new.room", edge: "left" }],
      sync: [
        {
          ...MARK,
          digest: "d",
          state: "s",
          text: "t",
          pixelText: true,
          room: 1,
          score: 0,
          patchGeneration: 0,
          modal: null,
        },
      ],
      clock: [{ tick: 0, n: 1, sound: 1, cycle: true }],
      end: { ...MARK, reason: "quit" },
    },
  ],
};

const RETAINED = {
  id: "branch",
  boot: BOOT,
  from: { segment: "s1", seq: 0, tick: 0 },
  retainedAt: 1,
  session: {},
};
const HISTORY: Complete<ProjectHistory> = {
  recording: RECORDING,
  branches: [RETAINED],
  staged: [RETAINED],
  bookmarks: [{ segment: "s1", seq: 0, tick: 0, label: "here", at: 1 }],
};

const HISTORY_SHAPE: Shape = {
  maps: [
    "recording.segments[].boot.files",
    "recording.segments[].boot.replay.viewCache.loops",
    "recording.segments[].anchors[].replay.viewCache.loops",
    "branches[].boot.replay.viewCache.loops",
    "staged[].boot.replay.viewCache.loops",
    "branches[].boot.files",
    "staged[].boot.files",
    "recording.segments[].events[].cause<projectImage>.files",
  ],
  opaque: [
    "branches[].session",
    "staged[].session",
    "recording.segments[].events[].cause<authoring>.snapshot",
  ],
  variants: {
    "recording.segments[].events[].cause": "kind",
    ...Object.fromEntries(
      [
        "recording.segments[].boot",
        "recording.segments[].anchors[]",
        "branches[].boot",
        "staged[].boot",
      ].map((at) => [`${at}.replay.continuation.modals[]`, "kind"]),
    ),
  },
};

test("HISTORY.JSON holds the listed fields", () => {
  const written: unknown = JSON.parse(historyArchiveData(HISTORY));
  assertFields("History", collect(written, HISTORY_SHAPE), HISTORY_FIELDS);
});

test("a live recording writes no field outside the History list", () => {
  const game = gameContainer(
    [
      "if (equaln(v0, 0)) { new.room(1); } call.v(v0); return;",
      "if (isset(f5)) { assignn(v50, 1); load.pic(v50); draw.pic(v50); show.pic(); } return;",
    ],
    (container) => container.putResource("picture", 1, new Uint8Array([0xff])),
  );
  const harness = workerHarness(game);
  // A clock that moves, so host polls run interpreter cycles.
  let now = 0;
  harness.ctx.ports.now = () => (now += 1000 / 60);
  onWorkerMessage(harness.ctx, { type: "boot", files: Object.fromEntries(game.files), words: [] });
  harness.ctx.fns.stopTimers();
  onWorkerMessage(harness.ctx, { type: "key", code: 65 });
  for (let poll = 0; poll < 12; poll++) harness.ctx.fns.hostTick();
  onWorkerMessage(harness.ctx, { type: "pause", paused: true });
  const segments = collectSegments(harness.control);
  assert.ok(segments.length > 0 && segments[0]!.anchors.length > 0, "the worker recorded");
  const found = collect({ recording: { segments } }, HISTORY_SHAPE);
  const unlisted = [...found].flatMap(([path, names]) =>
    [...names]
      .filter((name) => path !== "" && !words(HISTORY_FIELDS[path]).includes(name))
      .map((name) => `new saved field "${name}" at ${path}`),
  );
  assert.deepEqual(unlisted, [], `History: ${RELEASE_RULE}`);
});

// ---------- PROJECT.JSON and GAME.JSON ----------

const CONVENTIONS = { version: 0, legacyRoomMemory: true } as const;
const LIBRARY: Complete<CachedGameData["library"] & object> = {
  version: 1,
  revision: IDENTITY.revision,
  source: "authored",
  catalog: { id: "id", version: "1" },
  preview: "data:image/png;base64,eA==",
  profile: "2.936",
  workInProgress: true,
  description: "d",
  author: "a",
  license: "MIT",
  parent: IDENTITY,
  validation: {
    status: "ready",
    message: "Ready.",
    profile: "2.936",
    kind: "default",
    build: "2.936",
  },
};

const AUTHORING: Complete<AuthoringState> = {
  version: 1,
  music: { "1": { revision: HASH, tempo: 120 } },
  bindings: {
    hero: {
      kind: "view",
      num: 0,
      logic: 1,
      evidence: [{ logic: 1, line: 1, role: "r", text: "t", nearbyMessages: ["m"] }],
    },
  },
  world: {
    rooms: {
      "1": { title: "Hall", description: "d", exits: { north: 2 }, titleIsDefault: true },
    },
    facts: { a: "b" },
    quests: { q: { description: "d", requires: ["a"], completedFlag: "done" } },
    launches: {
      "1": {
        selected: "one",
        entries: [
          {
            id: "one",
            name: "One",
            note: "n",
            cameFrom: { room: 2, edge: 1 },
            flags: { a: true },
            variables: { a: 1 },
            items: { a: 1 },
            hero: { x: 1, y: 1 },
            seed: 1,
          },
        ],
      },
    },
  },
};

/** The state the Agent session really saves beside a project. */
function authoringState(): Record<string, unknown> {
  const state = createAgentSessionState();
  state.authoring = AUTHORING;
  state.sources.logics.set(1, "return();");
  const session = new AgentSession(
    { provider: "stub", apiKey: "", model: "stub" },
    () => {},
    state,
  );
  return session.getAuthoringState();
}

const RESULTS: { [K in AgentResult["kind"]]: Complete<Extract<AgentResult, { kind: K }>> } = {
  changes: { kind: "changes", documentId: HASH, resources: ["notes"], status: "applied" },
  resources: {
    kind: "resources",
    documentId: HASH,
    resources: ["notes"],
    snapshot: WORKSPACE,
    resourceSnapshots: { notes: WORKSPACE },
    profileId: "2.936",
  },
  commands: { kind: "commands", commands: ["look"] },
  table: { kind: "table", columns: ["a"], rows: [["b"]] },
  diagnostics: { kind: "diagnostics", items: [{ message: "m", resource: "notes" }] },
};

function chats(): Omit<Complete<AgentChats>, "chats"> & { chats: AgentChat[] } {
  const review: Complete<NonNullable<AgentChat["pendingReview"]>> = {
    label: "l",
    messageId: "m0",
    baseRevision: 0,
    baseDocumentId: HASH,
    baseCommit: "c",
    base: WORKSPACE,
    baseImage: WORKSPACE,
    candidate: WORKSPACE,
  };
  const message: Complete<AgentChat["messages"][number]> = {
    id: "m0",
    role: "assistant",
    text: "t",
    context: "c",
    request: {
      id: "r",
      mode: "create",
      capability: "edit",
      profileId: "2.936",
      documentId: HASH,
      revision: 0,
      context: "c",
    },
    taskId: "task",
    delivery: "received",
    result: RESULTS.changes,
    spend: { amount: 1, budget: 2, priceKnown: true, incomplete: false },
    review,
    testReport: "report",
    beforeCommit: "b",
    commit: "c",
  };
  const chat: Complete<Omit<AgentChat, "messages">> & { messages: AgentChat["messages"] } = {
    id: "one",
    title: "t",
    provider: "openai",
    model: "m",
    transcript: [],
    messages: [
      message,
      ...Object.values(RESULTS).map((result, index) => ({
        id: `m${index + 1}`,
        role: "assistant" as const,
        text: "t",
        result,
      })),
    ],
    background: false,
    archived: false,
    summary: "s",
    pendingReview: review,
    sessionId: "session",
  };
  return { format: "monotio.agi.chats", version: 1, active: "one", chats: [chat] };
}

function projectHistory() {
  const content = "text";
  const hash = projectContentHash(content, sha256Hex);
  const commit = {
    parent: HASH,
    documents: { notes: hash },
    changed: ["notes"],
    label: "l",
    origin: "agent" as const,
    author: "agent" as const,
    time: 1,
    chatId: "one",
    messageId: "m0",
  };
  const id = projectCommitId(commit, sha256Hex);
  const state: Complete<ProjectHistoryState> = {
    prunedParents: [HASH],
    blobs: { [hash]: content },
    commits: [{ id, ...commit }],
    cursor: id,
    future: [],
    tags: { first: id },
  };
  return writeProjectHistory(state, sha256Hex);
}

/**
 * A project with everything set. Chats and History are completed where they
 * are built: their lists hold some entries that set only what a variant needs.
 */
function cachedGame(): Complete<Omit<CachedGameData, "chats" | "projectHistory">> & {
  chats: AgentChats;
  projectHistory: PortableProjectHistory;
} {
  return {
    authoringConventions: CONVENTIONS,
    library: LIBRARY,
    projectId: PROJECT,
    templateId: "blank",
    generation: 1,
    title: "Game",
    authoredAt: "2026-01-01T00:00:00.000Z",
    provider: "openai",
    model: "m",
    sessionId: "session",
    imported: true,
    roomGeneration: true,
    projectHistory: projectHistory(),
    files: { "WORDS.TOK": new Uint8Array(52) },
    words: [["look", 1]],
    chats: chats(),
    transcript: [],
    authoringState: authoringState(),
    conversationHistory: [{ provider: "openai", model: "m", transcript: [] }],
    references: [
      {
        id: "ref",
        kind: "character",
        target: 1,
        brief: "b",
        images: [{ facing: "right", png: "eA==", mime: "image/png", width: 1, height: 1 }],
        attachedAt: IDENTITY,
        origin: IDENTITY,
        stale: true,
        sheet: { poses: 1, celHeight: 1, symmetric: true },
        staged: {
          num: 1,
          payload: "eA==",
          input: {} as never,
          loops: [{ facing: "right", cels: [{ width: 1, height: 1 }] }],
          warnings: ["w"],
          substitutions: ["s"],
        },
      },
    ],
    recoveryDraft: writeProjectRecovery(
      { revision: IDENTITY.revision, authoring: HASH, profileId: "2.936" },
      {
        changes: [
          { key: "logic:1", version: 1, content: "text" },
          { key: "picture:1", version: 1, content: new Uint8Array([1]) },
          { key: "logic:2", version: 1, content: null },
        ],
        groups: [["logic:1", "picture:1"]],
      },
    ),
    workspace: WORKSPACE,
  };
}

async function written(name: string, entries: { name: string; data: string | Uint8Array }[]) {
  const entry = entries.find((candidate) => candidate.name === name);
  assert.ok(entry && typeof entry.data === "string", `${name} was written`);
  return JSON.parse(entry.data) as unknown;
}

const PROJECT_SHAPE: Shape = {
  maps: [
    "authoringState.authoring.music",
    "authoringState.authoring.bindings",
    "authoringState.authoring.world.rooms",
    "authoringState.authoring.world.rooms.*.exits",
    "authoringState.authoring.world.facts",
    "authoringState.authoring.world.quests",
    "authoringState.authoring.world.launches",
    "authoringState.authoring.world.launches.*.entries[].flags",
    "authoringState.authoring.world.launches.*.entries[].variables",
    "authoringState.authoring.world.launches.*.entries[].items",
    "chats.chats[].messages[].result<resources>.resourceSnapshots",
    "projectHistory.blobs",
    "projectHistory.commits[].documents",
    "projectHistory.tags",
  ],
  opaque: [
    // The Agent's messages in the provider's own shape.
    "authoringState.chat",
    "chats.chats[].transcript",
    "conversation.messages",
    "conversationHistory[].transcript",
    // A VIEW spec has its own builder, which defines its fields.
    "references[].staged.input",
  ],
  variants: {
    "chats.chats[].messages[].result": "kind",
  },
};

test("PROJECT.JSON holds the listed fields", async () => {
  const entries = await collectProjectArchiveEntries(cachedGame());
  const project = await written("PROJECT.JSON", entries);
  assertFields("PROJECT.JSON", collect(project, PROJECT_SHAPE), PROJECT_JSON_FIELDS);
});

test("GAME.JSON holds the listed fields", async () => {
  const game = await written("GAME.JSON", gameEntries(cachedGame()));
  assertFields("GAME.JSON", collect(game, {}), GAME_JSON_FIELDS);
});

// ---------- draft records ----------

/** Names each draft record found in storage, so each gets its own row in the list. */
function recordKind(row: Record<string, unknown>): string {
  const format = String(row["format"]).replace("monotio.agi.", "");
  return (
    {
      "part-draft": "partDraft",
      "part-drafts": "partDraftList",
      "workspace-draft": "workspaceDraft",
      "workspace-drafts": "workspaceDraftList",
    }[format] ?? format
  );
}

test("the browser's draft records hold the listed fields", async (t) => {
  const found: Found = new Map();
  const see = (kind: string, value: unknown) => collect({ [kind]: value }, {}, "", found);
  const seeRow = (value: unknown) => {
    const row = value as Record<string, unknown>;
    const format = row["format"];
    if (typeof format === "string" && format.includes("draft")) see(recordKind(row), row);
  };
  const put = records.set.bind(records);
  t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    return put(key, value);
  });
  const entries = new Map<string, string>();
  const journal = {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem(key: string, value: string) {
      see("partDraft", JSON.parse(value));
      entries.set(key, value);
    },
    removeItem: (key: string) => entries.delete(key),
  };

  /** The game's part an edit is judged against. */
  const read = (key: string) => (key === "notes" ? "as the game has it" : undefined);

  // A draft installed with an imported project.
  for (const row of importedPartDraftRows("imported", "initial", HASH, {
    changes: [
      { key: "notes", content: "a", version: 1 },
      { key: "logic:1", content: "b", version: 1 },
    ],
    groups: [["logic:1", "notes"]],
  }))
    seeRow(row);

  // Typing while the first write is in flight, then discarding.
  const typing = openProjectDrafts({ projectId: "typing", lifetime: "initial", journal, read });
  await typing.ready;
  typing.stage([
    { key: "notes", content: "first" },
    { key: "picture:1", content: new Uint8Array([1]) },
  ]);
  let again = true;
  const inFlight = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    if (again && key === "part-drafts/typing/notes") {
      again = false;
      typing.stage([{ key: "notes", content: "second" }]);
    }
    return put(key, value);
  });
  await typing.flush();
  inFlight.mock.restore();
  t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    return put(key, value);
  });

  // A remix carries its draft, then a superseded copy and a discard are retired.
  const remix = openProjectDrafts({
    projectId: "remix",
    lifetime: "initial",
    journal,
    read,
    transferFrom: typing,
  });
  await remix.ready;
  await remix.flush();
  remix.stage([{ key: "logic:1", content: "x" }]);
  await remix.flush();
  await remix.clear();
  remix.dispose();

  // A number change, interrupted after the game was saved.
  const move = { from: "logic:1", to: "logic:2", commit: "move", before: "old", after: "new" };
  const history = {
    cursor: "move",
    commits: [
      {
        id: "move",
        parent: null,
        label: "Change number",
        origin: "logic" as const,
        author: "creator" as const,
        time: 0,
        documents: {},
        changed: [move.from, move.to],
      },
    ],
  };
  let image = move.before;
  const input = {
    projectId: "move",
    lifetime: "initial",
    journal,
    currentImage: () => image,
    read: (key: string) =>
      key === "world" ? JSON.stringify({ rooms: { "1": { title: image } } }) : undefined,
  };
  const moving = openProjectDrafts(input);
  await moving.ready;
  moving.stage([
    { key: move.from, content: "applied" },
    { key: "world", content: JSON.stringify({ rooms: { "1": { title: "Mine" } } }) },
  ]);
  await moving.prepareRenumber(move, moving.editVersion());
  moving.stage([{ key: "world", content: JSON.stringify({ rooms: { "1": { title: "Two" } } }) }]);
  image = move.after;
  const side = (documentId: string) => {
    const world = JSON.stringify({ rooms: {} });
    return { documentId, world, read: (key: string) => (key === "world" ? world : undefined) };
  };
  moving.rebase(side(move.before), side(move.after));
  moving.stage([{ key: move.from, content: "late source" }]);
  moving.dispose();
  const unavailable = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    if (key === `part-drafts/move/${move.from}`)
      throw new DOMException("IndexedDB full", "QuotaExceededError");
    return put(key, value);
  });
  const recovered = openProjectDrafts({ ...input, savedHistory: history });
  await recovered.ready;
  await recovered.flush().catch(() => {});
  unavailable.mock.restore();
  recovered.dispose();
  typing.dispose();

  // Typing at the new number while an Update moves the part there.
  const update = openProjectDrafts({ projectId: "update", lifetime: "initial", journal, read });
  await update.ready;
  update.stage([{ key: move.from, content: "kept" }]);
  await update.flush();
  const applied = update.editVersion();
  let typed = false;
  const arrives = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    if (!typed && key === "part-drafts/update") {
      typed = true;
      update.stage([{ key: move.to, content: "typed as it arrives" }]);
    }
    return put(key, value);
  });
  await update.clear(applied, move);
  arrives.mock.restore();
  update.dispose();

  // A detached workspace's draft.
  const projectId = testProjectId("saved-field-workspace");
  const commit = await commitProject({
    projectId,
    commitId: crypto.randomUUID(),
    workspaceId: "creator",
    buildId: HASH,
    expected: null,
    documents: [],
    data: {
      title: "Draft",
      provider: "",
      model: "",
      files: { "WORDS.TOK": new Uint8Array(52) },
      words: [],
    },
  });
  const saved = commit.receipt.saved;
  t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    seeRow(value);
    return put(key, value);
  });
  await saveProjectDraft({
    projectId,
    workspaceId: "tab-one",
    expectedReceipt: null,
    expected: { generation: saved.generation, lifetime: saved.lifetime },
    recovery: writeProjectRecovery(
      { revision: saved.revision, authoring: saved.authoring, profileId: "2.936" },
      {
        changes: [
          { key: "logic:1", version: 1, content: "text" },
          { key: "picture:1", version: 1, content: new Uint8Array([1]) },
          { key: "logic:2", version: 1, content: null },
        ],
        groups: [["logic:1", "picture:1"]],
      },
    ),
  });
  found.delete("");
  assertFields("Draft records", found, DRAFT_FIELDS);
});

test("an unfinished Agent task holds the listed fields", async () => {
  const content: Complete<AgentTaskContent> = {
    chatId: "chat-1",
    provider: "anthropic",
    model: "claude-opus-5-5",
    decisions: 0,
    transcript: ["the provider's own messages"],
    received: ["chat-2"],
    answers: [{ text: "Yes.", needsHandover: false }],
    awaitingAnswer: true,
    label: "Room text",
    changes: [{ key: "logic:1", before: "return;", content: null }],
    review: false,
    spend: { amount: 1, budget: 5, allowance: 5, priceKnown: true, incomplete: false },
  };
  const key = await writeAgentTask({ projectId: "task", lifetime: "initial" }, "task-1", content);
  assertFields("The task record", collect(records.get(key), {}), AGENT_TASK_FIELDS);
});
